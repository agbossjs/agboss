/** Small projects for the Day-2 commands' tests (#1625), made in the package's own ignored scratch folder. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const scratch = new URL("../.scaffold-tmp", import.meta.url).pathname;

const created: string[] = [];

/** A fresh empty folder in the scratch area. */
export function freshRoot(prefix: string): string {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, `${prefix}-`));
  created.push(root);
  return root;
}

/** Removes every folder `freshRoot` made. */
export function removeRoots(): void {
  for (const root of created.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** Writes `files` (project path → text) under `root`. */
export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

export const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    experimentalDecorators: true,
  },
  include: ["src", "tests"],
});

/** A project of static sources only (read, never run): one agent with a test, one tool without. */
export const STATIC_PROJECT: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify({
    name: "p",
    type: "module",
    agboss: { application: "src/desk.application.ts" },
  }),
  "tsconfig.json": TSCONFIG,
  "src/desk.application.ts": [
    'import { Application } from "@agboss/core";',
    'import { BillingAgent } from "./billing.agent.js";',
    'import { RefundTool } from "./refund.tool.js";',
    "export const all = [BillingAgent, RefundTool];",
    '@Application({ name: "desk-application", version: "1.0.0", workflows: [] })',
    "export class DeskApplication {}",
    "",
  ].join("\n"),
  "src/billing.agent.ts":
    'import { Agent } from "@agboss/core";\n@Agent({ name: "billing-agent", description: "x" })\nexport class BillingAgent {}\n',
  "src/refund.tool.ts":
    'import { Tool } from "@agboss/core";\n@Tool({ description: "x" })\nexport class RefundTool {}\n',
  "tests/billing.agent.test.ts":
    'import { expect, it } from "vitest";\nimport { BillingAgent } from "../src/billing.agent.js";\nit("exists", () => {\n  expect(BillingAgent).toBeDefined();\n});\n',
};
