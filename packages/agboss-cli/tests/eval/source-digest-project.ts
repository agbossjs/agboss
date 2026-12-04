import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The compiler options the analyzer would take as defaults: a project of the pull request has its own `tsconfig.json`. */
export const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    experimentalDecorators: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
  },
});

/** A project of files (path → text) in a temporary folder: the suites under `eval-suites/`, the application in `src/`. */
export function sourceProject(files: Readonly<Record<string, string>>): {
  readonly root: string;
  readonly applicationFile: string;
} {
  const root = mkdtempSync(join(tmpdir(), "agboss-1467-source-"));
  const all = {
    "package.json": '{"name":"desk"}',
    "tsconfig.json": TSCONFIG,
    "src/desk.application.ts": "export const desk = 1;\n",
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, applicationFile: join(root, "src", "desk.application.ts") };
}

/** Rewrites one file of a project. */
export function rewrite(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

export const link = (root: string, path: string, target: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(target, join(root, path));
};

/** Two cases, a judge and a stub: the shape of a suite. */
export const SUITE = [
  'import { EvalSuite } from "@agboss/core/eval";',
  'import { DeskStart } from "../src/desk.workflow.js";',
  'import { Refunds } from "../src/refunds.agent.js";',
  'import { QualityJudge } from "../src/quality.judge.js";',
  'import { ORDER } from "./data.js";',
  "",
  "@EvalSuite({",
  '  name: "desk-eval-suite",',
  "  start: DeskStart,",
  "  judges: [QualityJudge],",
  "  runs: 1,",
  "  cases: [",
  '    { name: "refund-order-7", turns: [{ input: ORDER }], expected: { status: "finished" } },',
  '    { name: "refund-order-8", turns: [{ input: { text: "Refund 8" } }], agent: Refunds },',
  "  ],",
  "})",
  "export class DeskSuite {}",
  "",
].join("\n");

export const FILES: Readonly<Record<string, string>> = {
  "eval-suites/desk.eval-suite.ts": SUITE,
  "eval-suites/data.ts": 'export const ORDER = { text: "Refund order 7" };\n',
  "src/desk.workflow.ts": "export class DeskStart {}\n",
  "src/refunds.agent.ts": [
    'import { Agent } from "@agboss/core";',
    'import { helper } from "./helper.js";',
    '@Agent({ name: "refunds-agent" })',
    "export class Refunds { run() { return helper(); } }",
    "",
  ].join("\n"),
  "src/helper.ts": 'export const helper = () => "v1";\n',
  "src/quality.judge.ts": [
    'import { Judge } from "@agboss/core";',
    '@Judge({ name: "quality-judge", threshold: 0.8, prompt: "./quality.prompt.md" })',
    "export class QualityJudge {}",
    "",
  ].join("\n"),
  "src/quality.prompt.md": "Is the refund polite?\n",
};
