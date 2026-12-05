import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ComponentKind } from "@agboss/core";
import { COMPONENT_DECORATORS } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { openSourceProject } from "../../src/analysis/source-project.js";
import { TEST_TSCONFIG } from "./project.js";
import { coverageOf } from "../../src/analysis/test-coverage.js";
import { testFilesOf } from "../../src/analysis/test-files.js";
import { KIND_OF_DECORATOR, TIER_OF_KIND } from "../../src/analysis/test-tiers.js";

/** A project folder of the given files, its coverage from `src/app.ts`, by class. */
function coverageByClass(files: Readonly<Record<string, string>>): Record<string, string> {
  const root = mkdtempSync(join(tmpdir(), "agboss-997-tests-"));
  writeFileSync(join(root, "tsconfig.json"), TEST_TSCONFIG);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const tests = testFilesOf(root);
  const project = openSourceProject({ root, files: ["src/app.ts", ...tests] });
  return Object.fromEntries(
    coverageOf(project, "src/app.ts", tests).map((one) => [one.className, one.status]),
  );
}

const IMPORTS =
  'import { Tool, Agent, Injectable, Workflow, WorkflowStart, ModelProvider } from "@agboss/core";';
const APP = [
  IMPORTS,
  'import { RefundTool } from "./refund.tool.js";',
  'import { DeskAgent } from "./desk.agent.js";',
  'import { Mailer } from "./mailer.js";',
  'import { DeskWorkflow } from "./desk.workflow.js";',
  'import { Provider } from "./provider.js";',
  "export const all = [RefundTool, DeskAgent, Mailer, DeskWorkflow, Provider];",
].join("\n");
const SOURCES = {
  "src/app.ts": APP,
  "src/refund.tool.ts": `${IMPORTS}\n@Tool({ name: "refund-tool" })\nexport class RefundTool { execute() { return 1; } }\n`,
  "src/desk.agent.ts": `${IMPORTS}\n@Agent({ name: "desk-agent", tools: [RefundTool] })\nexport class DeskAgent {}\n`,
  "src/mailer.ts": `${IMPORTS}\n@Injectable()\nexport class Mailer { send() {} }\n`,
  "src/desk.start.ts": `${IMPORTS}\n@WorkflowStart({ name: "s" })\nexport class DeskStart {}\n`,
  "src/desk.workflow.ts": `${IMPORTS}\nimport { DeskStart } from "./desk.start.js";\n@Workflow({ name: "w" })\nexport class DeskWorkflow { static start = DeskStart; }\n`,
  "src/provider.ts": `${IMPORTS}\n@ModelProvider({ name: "p" })\nexport class Provider {}\n`,
};

describe("#997: which component has a test", () => {
  it("a project with no test reports every component with code of its own as missing, and the declarations as exempt", () => {
    expect(coverageByClass(SOURCES)).toEqual({
      RefundTool: "missing",
      DeskAgent: "missing",
      Mailer: "missing",
      DeskWorkflow: "missing",
      DeskStart: "exempt",
      Provider: "exempt",
    });
  });

  it("a test that references the class and asserts covers it; a workflow by one of its starts", () => {
    const found = coverageByClass({
      ...SOURCES,
      "tests/refund.test.ts": [
        'import { expect, it } from "vitest";',
        'import { RefundTool } from "../src/refund.tool.js";',
        'it("refunds", () => { expect(new RefundTool().execute()).toBe(1); });',
      ].join("\n"),
      "tests/desk.test.ts": [
        'import { expect, it } from "vitest";',
        'import { DeskStart } from "../src/desk.start.js";',
        'it("starts", () => { expect(DeskStart).toBeDefined(); });',
      ].join("\n"),
    });

    expect(found.RefundTool).toBe("covered");
    expect(found.DeskWorkflow).toBe("covered");
    expect(found.Mailer).toBe("missing");
  });

  it("todo, skip, no assertion and .only do not count: the component is incomplete", () => {
    const found = coverageByClass({
      ...SOURCES,
      "tests/refund.test.ts": [
        'import { it } from "vitest";',
        'import { RefundTool } from "../src/refund.tool.js";',
        'it.todo("refunds");',
        'it.skip("later", () => { RefundTool.name; });',
        'it("nothing asserted", () => { RefundTool.name; });',
      ].join("\n"),
      "tests/mailer.test.ts": [
        'import { expect, it } from "vitest";',
        'import { Mailer } from "../src/mailer.js";',
        'it.only("sends", () => { expect(new Mailer()).toBeDefined(); });',
      ].join("\n"),
    });

    expect(found.RefundTool).toBe("incomplete");
    expect(found.Mailer).toBe("incomplete");
  });

  it("an agent with tools needs testAgent; a test through a workflow runner is not enough", () => {
    const test = (call: string): Record<string, string> => ({
      ...SOURCES,
      "tests/desk.test.ts": [
        'import { expect, it } from "vitest";',
        'import { testAgent, testWith } from "@agboss/core/testing";',
        'import { DeskAgent } from "../src/desk.agent.js";',
        `it("runs", async () => { ${call}; expect(DeskAgent).toBeDefined(); });`,
      ].join("\n"),
    });

    expect(coverageByClass(test("testWith(DeskAgent)")).DeskAgent).toBe("needs-test-agent");
    expect(coverageByClass(test("await testAgent(DeskAgent)")).DeskAgent).toBe("covered");
  });

  it("a shared helper that holds the runner covers what it imports; its own imports of components do not leak", () => {
    const found = coverageByClass({
      ...SOURCES,
      "tests/support/runners.ts": [
        'import { RefundTool } from "../../src/refund.tool.js";',
        "export const refund = () => new RefundTool().execute();",
      ].join("\n"),
      "tests/refund.test.ts": [
        'import { expect, it } from "vitest";',
        'import { refund } from "./support/runners.js";',
        'it("refunds", () => { expect(refund()).toBe(1); });',
      ].join("\n"),
    });

    expect(found.RefundTool).toBe("covered");
    expect(found.DeskAgent).toBe("missing");
  });

  it("a fixture bound to testWith(…) counts as the test function", () => {
    const found = coverageByClass({
      ...SOURCES,
      "tests/mailer.test.ts": [
        'import { expect } from "vitest";',
        'import { testWith } from "@agboss/core/testing";',
        'import { Mailer } from "../src/mailer.js";',
        "const test = testWith(Mailer);",
        'test("sends", async ({ app }) => { expect(app).toBeDefined(); });',
      ].join("\n"),
    });

    expect(found.Mailer).toBe("covered");
  });
});

describe("#997: every kind has a tier", () => {
  it("every ComponentKind is classified, and every decorator names a kind", () => {
    for (const kind of Object.values(ComponentKind)) expect(TIER_OF_KIND[kind], kind).toBeDefined();
    expect(Object.keys(TIER_OF_KIND)).toHaveLength(Object.values(ComponentKind).length);
    for (const decorator of COMPONENT_DECORATORS)
      expect(KIND_OF_DECORATOR[decorator], decorator).toBeDefined();
  });
});
