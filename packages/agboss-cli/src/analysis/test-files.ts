import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * The tests of one test file, read from its source (#997): which are real — a body with an
 * assertion —, which are hollow (`todo`, skipped, or asserting nothing), whether any is `.only`, and
 * whether the file runs `testAgent`. A file is told by its name (`*.test.ts`, `*.spec.ts`).
 */

/** What a test file holds. */
export interface TestCounts {
  /** Tests with a body and an assertion. */
  readonly real: number;
  /** `todo`, `skip`, or a body with no assertion. */
  readonly hollow: number;
  readonly hasOnly: boolean;
  readonly callsTestAgent: boolean;
}

export const TEST_NAME = /\.(test|spec)\.[cm]?tsx?$/u;
const TEST_ROOTS: ReadonlySet<string> = new Set(["it", "test", "specify"]);
const ASSERTION = /^(expect|assert)/u;

/** The project's test files, POSIX relative to `root`: by name, never under `node_modules`. */
export function testFilesOf(root: string): readonly string[] {
  const walk = (dir: string, base: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
      const path = base === "" ? entry.name : `${base}/${entry.name}`;
      if (entry.isDirectory()) return walk(join(dir, entry.name), path);
      return TEST_NAME.test(entry.name) ? [path] : [];
    });
  return walk(root, "").sort();
}

/** The root identifier and the property names of a call's callee: `it.skip` is `it` + `skip`. */
function calleeOf(node: ts.Expression): { root: string; modifiers: string[] } | undefined {
  const modifiers: string[] = [];
  let current = node;
  for (;;) {
    if (ts.isPropertyAccessExpression(current)) {
      modifiers.unshift(current.name.text);
      current = current.expression;
    } else if (ts.isCallExpression(current)) current = current.expression;
    else break;
  }
  return ts.isIdentifier(current) ? { root: current.text, modifiers } : undefined;
}

/** Whether a call asserts: `expect(…)`, `assert…(…)`, `expect.…`. */
function isAssertion(call: ts.CallExpression): boolean {
  const callee = calleeOf(call.expression);
  return callee !== undefined && ASSERTION.test(callee.root);
}

/** Whether a node holds a call that asserts. */
function hasAssertion(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child) && isAssertion(child)) found = true;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** The name a variable's initializer calls: `testWith(App)` → `testWith`, `test.extend({…})` → `extend`. */
function calledName(initializer: ts.CallExpression): string {
  const callee = initializer.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
}

/** The names a file binds to `testWith(…)` / `.extend(…)`: a fixture that is called as a test. */
function testAliasesOf(file: ts.SourceFile): ReadonlySet<string> {
  const aliases = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isCallExpression(node.initializer) &&
      ["testWith", "extend"].includes(calledName(node.initializer))
    )
      aliases.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return aliases;
}

/** One call of a test: its modifiers (`only`, `skip`, `todo`) and its body. */
interface TestCall {
  readonly modifiers: readonly string[];
  readonly body: ts.Node | undefined;
}

/** The call as a test, or undefined when it is not one (`describe`, a helper, `test.extend`). */
function testCallOf(node: ts.CallExpression, aliases: ReadonlySet<string>): TestCall | undefined {
  const callee = calleeOf(node.expression);
  if (callee === undefined || callee.modifiers.includes("extend")) return undefined;
  if (!TEST_ROOTS.has(callee.root) && !aliases.has(callee.root)) return undefined;
  const body = node.arguments.find(
    (argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument),
  );
  return { modifiers: callee.modifiers, body };
}

const isHollow = (call: TestCall): boolean =>
  call.modifiers.includes("todo") ||
  call.modifiers.includes("skip") ||
  call.body === undefined ||
  !hasAssertion(call.body);

const isTestAgentCall = (node: ts.CallExpression): boolean =>
  ts.isIdentifier(node.expression) && node.expression.text === "testAgent";

/** The tests of one file: real, hollow, `.only`, and whether it calls `testAgent`. */
export function countsOf(file: ts.SourceFile): TestCounts {
  const aliases = testAliasesOf(file);
  let real = 0;
  let hollow = 0;
  let hasOnly = false;
  let callsTestAgent = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      callsTestAgent ||= isTestAgentCall(node);
      const call = testCallOf(node, aliases);
      if (call !== undefined) {
        hasOnly ||= call.modifiers.includes("only");
        if (isHollow(call)) hollow += 1;
        else real += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { real, hollow, hasOnly, callsTestAgent };
}
