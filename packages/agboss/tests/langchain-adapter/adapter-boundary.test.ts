/**
 * #1553 AC1 — `src/langchain-adapter/` is the one importer of `@langchain/*` in `@agboss/core`'s
 * sources and tests (`no-restricted-imports`, scripts/eslint-isolation.mjs, turned on by the
 * import rewrite), `studio*.ts` the CLI's; the root API names no LangChain type, and
 * `@agboss/core/stores` exports the checkpoint saver contract.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { TSESLint } from "@typescript-eslint/utils";
import ts from "typescript";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";
import * as adapter from "../../src/langchain-adapter/index.js";
import * as testing from "../../src/langchain-adapter/testing.js";
import * as stores from "../../src/stores/index.js";

const repo = new URL("../../../../", import.meta.url).pathname;

interface ConfigObject {
  readonly files?: readonly string[];
  readonly ignores?: readonly string[];
  readonly rules?: Readonly<Record<string, unknown>>;
}
interface Isolation {
  readonly LANGCHAIN_GATE: boolean;
  readonly isolationRules: readonly ConfigObject[];
  readonly cliLangchainPatterns: readonly { regex: string }[];
}
interface Rewrite {
  readonly GATE_OFF: string;
  readonly GATE_ON: string;
  readonly run: (root: string, options: { write: boolean }) => Promise<readonly string[]>;
  readonly rewrite: (
    root: string,
    file: string,
    text: string,
    table: unknown,
  ) => Promise<string | undefined>;
  readonly adapterExports: (root: string) => unknown;
  readonly filesOf: (root: string) => readonly string[];
}
const isolationFile = join(repo, "scripts/eslint-isolation.mjs");
const isolation = (await import(isolationFile)) as Isolation;
const codemod = (await import(join(repo, "scripts/rewrite-langchain-imports.mjs"))) as Rewrite;
/** The isolation rules as they are once the gate is on (the module, its one constant flipped). */
const gated = (await import(
  `data:text/javascript,${encodeURIComponent(
    readFileSync(isolationFile, "utf8").replace(codemod.GATE_OFF, codemod.GATE_ON),
  )}`
)) as Isolation;

const linter = new TSESLint.Linter({ configType: "flat" });
const configsOf = (rules: readonly ConfigObject[]): TSESLint.FlatConfig.ConfigArray =>
  rules
    .filter((entry) => entry.rules?.["no-restricted-imports"] !== undefined)
    .map((entry) => ({
      ...entry,
      languageOptions: { parser: tseslint.parser },
    })) as TSESLint.FlatConfig.ConfigArray;
const refused = (rules: readonly ConfigObject[], code: string, file: string): readonly string[] =>
  linter
    .verify(code, configsOf(rules), file)
    .filter((message) => message.ruleId === "no-restricted-imports")
    .map((message) => message.message);

/** The `@langchain/*` modules a file's code names: imports, re-exports, `import()`, `vi.mock()`, `typeof import()` — never a string. */
/** The module a declaration, `import()`, `vi.mock()` or `typeof import()` names, if it is one of these. */
function moduleOf(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportTypeNode(node))
    return ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  const isCall =
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === "mock");
  return isCall ? node.arguments[0] : undefined;
}

/** The `@langchain/*` modules a file's code names: imports, re-exports, `import()`, `vi.mock()`, `typeof import()` — never a string. */
function langchainModulesOf(text: string): readonly string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const specifier = moduleOf(node);
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith("@langchain/")) {
      found.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const LANGGRAPH = 'import { StateGraph } from "@langchain/langgraph";';
const MESSAGES = 'import type { BaseMessage } from "@langchain/core/messages";';
const ADAPTER_RULE = "Import @langchain/* only through src/langchain-adapter/ (#1553).";

describe("#1553 AC1: the adapter is the one importer of @langchain/*", () => {
  it("forbids @langchain/* outside adapter & keeps root API clean", () => {
    for (const file of [
      "packages/agboss/src/run/probe.ts",
      "packages/agboss/src/routers/probe.ts",
      "packages/agboss/src/tools/probe.ts",
      "packages/agboss/src/turns/probe.ts",
      "packages/agboss/src/llm/probe.ts",
      "packages/agboss/src/models/probe.ts",
      "packages/agboss/tests/run/probe.test.ts",
    ]) {
      expect(refused(gated.isolationRules, LANGGRAPH, file), file).toEqual([
        expect.stringContaining(ADAPTER_RULE),
      ]);
      expect(refused(gated.isolationRules, MESSAGES, file), file).toEqual([
        expect.stringContaining(ADAPTER_RULE),
      ]);
    }
    expect(
      refused(gated.isolationRules, LANGGRAPH, "packages/agboss/src/langchain-adapter/graph.ts"),
    ).toEqual([]);
    expect(readFileSync(join(repo, "packages/agboss/api/agboss.api.md"), "utf8")).not.toContain(
      "@langchain/",
    );
  });

  it("the gate is off until the imports are rewritten, and the rewrite turns it on", async () => {
    expect(gated.LANGCHAIN_GATE).toBe(true);
    const pending = await codemod.run(repo, { write: false });

    // on: nothing left to rewrite; off: the rewrite's last change is the gate
    expect(pending).toEqual(
      isolation.LANGCHAIN_GATE ? [] : expect.arrayContaining(["scripts/eslint-isolation.mjs"]),
    );
  });

  it("after the rewrite no file of packages/agboss/{src,tests} names an @langchain/* module", async () => {
    const table = codemod.adapterExports(repo);
    // a file whose text never says "@langchain/" names no such module: only the few that do are parsed
    const naming = codemod
      .filesOf(repo)
      .map((file) => ({ file, text: readFileSync(file, "utf8") }))
      .filter(({ text }) => text.includes("@langchain/"));
    const left: string[] = [];
    for (const { file, text } of naming) {
      const next = (await codemod.rewrite(repo, file, text, table)) ?? text;
      if (langchainModulesOf(next).length > 0) left.push(relative(repo, file));
    }

    expect(naming.length).toBeGreaterThan(0); // the comments and strings that name LangChain packages
    expect(left).toEqual([]);
  });

  it("only src/llm and src/models import the adapter's lazy OpenAI client (#956, #646)", () => {
    const rule = "Model clients are created only behind ModelGateway (src/llm/gateway.ts).";
    const code = 'import { loadChatOpenAI } from "../langchain-adapter/openai.js";';

    expect(refused(isolation.isolationRules, code, "packages/agboss/src/run/probe.ts")).toEqual([
      expect.stringContaining(rule),
    ]);
    expect(refused(isolation.isolationRules, code, "packages/agboss/src/models/probe.ts")).toEqual(
      [],
    );
    expect(
      readFileSync(join(repo, "packages/agboss/src/langchain-adapter/index.ts"), "utf8"),
    ).not.toMatch(/from "\.\/(openai|testing)\.js"/);
  });

  it("the test-only names live in testing.js, which no entry of the package imports", () => {
    expect(Object.keys(testing).sort()).toEqual([
      "ChatOpenAI",
      "FakeListChatModel",
      "FakeStreamingChatModel",
      "tool",
    ]);
    for (const name of Object.keys(testing)) expect(adapter, name).not.toHaveProperty(name);
    const entries = codemod
      .filesOf(repo)
      .filter((file) => file.includes("/packages/agboss/src/"))
      .filter((file) => readFileSync(file, "utf8").includes("langchain-adapter/testing.js"));
    expect(entries).toEqual([]);
  });

  it("the CLI imports @langchain/* only in src/cli/studio*.ts", () => {
    const cli = join(repo, "packages/agboss-cli/src");
    const importers = readdirSync(cli, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .filter((file) => readFileSync(join(cli, file), "utf8").includes('from "@langchain/'));

    expect(importers).toEqual(["cli/studio-server.ts"]);
    expect(isolation.cliLangchainPatterns.map((pattern) => pattern.regex)).toEqual([
      "^@langchain/",
    ]);
  });

  it("@agboss/core/stores exports the checkpoint saver contract the runtime compiles with", () => {
    expect(stores.BaseCheckpointSaver).toBe(adapter.BaseCheckpointSaver);
    expect(stores.copyCheckpoint).toBe(adapter.copyCheckpoint);
    expect(stores.emptyCheckpoint).toBe(adapter.emptyCheckpoint);
    expect(new adapter.MemorySaver()).toBeInstanceOf(stores.BaseCheckpointSaver);
    const report = readFileSync(join(repo, "packages/agboss/api/agboss-stores.api.md"), "utf8");
    for (const name of [
      "BaseCheckpointSaver",
      "copyCheckpoint",
      "emptyCheckpoint",
      "Checkpoint",
      "CheckpointTuple",
      "CheckpointMetadata",
      "CheckpointListOptions",
      "ChannelVersions",
      "PendingWrite",
      "RunnableConfig",
    ]) {
      expect(report, name).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });
});
