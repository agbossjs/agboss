import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { fromTop } from "../cli/base-project.js";
import type { CommandContext } from "../cli/context.js";
import { runTrustedGit } from "./policy-git.js";
import { decoratorOptionsOf, stringOf, unwrapped, valueOf } from "./source-digest/suite-options.js";

/**
 * The node each suite's `target` names, read from the TypeScript text alone (#1589, ADR-0038): no module is imported and no
 * code of the tree run, so `gate check --pr` can ask what a record signed before `0.1.4` — which does not say which node its
 * suite ran — was a suite of. From the base branch's tree when a ref is given (the pull request cannot re-point a suite
 * and be believed), else from the working tree. A suite of a workflow, a name that is not written out and a class that two
 * files name alike are not resolved: they have no entry, and a scope that names nodes then fails closed.
 */

const SKIPPED = new Set(["node_modules", "dist", ".git", ".stryker-tmp", "coverage"]);
const NODE_DECORATORS: ReadonlySet<string> = new Set(["Agent", "Router"]);
/** No source file this big is a suite or a component. */
const MAX_BYTES = 1_000_000;

/** What the files say: the name each node class is declared with, and the class each suite targets. */
interface Found {
  readonly names: Map<string, string | null>;
  readonly targets: Map<string, string>;
}

const decoratorsOf = (node: ts.ClassDeclaration): readonly ts.Decorator[] =>
  ts.getDecorators(node) ?? [];

const calleeOf = (decorator: ts.Decorator): string | undefined => {
  const call = decorator.expression;
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression)
    ? call.expression.text
    : undefined;
};

/** The class an `@EvalSuite` names as its `target`, when it is written as a plain name. */
function targetNameOf(options: ts.ObjectLiteralExpression): string | undefined {
  const target = valueOf(options, "target");
  const inner = target === undefined ? undefined : unwrapped(target);
  return inner !== undefined && ts.isIdentifier(inner) ? inner.text : undefined;
}

/** What one decorator says: a suite's target by the suite's name, or a node class's name. */
function readDecorator(decorator: ts.Decorator, className: string, found: Found): void {
  const callee = calleeOf(decorator);
  const options = decoratorOptionsOf(decorator);
  const name = options === undefined ? undefined : stringOf(valueOf(options, "name"));
  if (callee === undefined || options === undefined || name === undefined) return;
  if (callee === "EvalSuite") {
    const target = targetNameOf(options);
    if (target !== undefined) found.targets.set(name, target);
  } else if (NODE_DECORATORS.has(callee)) {
    found.names.set(className, found.names.has(className) ? null : name);
  }
}

function readClass(statement: ts.ClassDeclaration, found: Found): void {
  if (statement.name === undefined) return;
  for (const decorator of decoratorsOf(statement))
    readDecorator(decorator, statement.name.text, found);
}

/** Reads one file: node classes by class name (`null` when two are alike), suites by name. */
function readFile(text: string, found: Found): void {
  const source = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, false);
  for (const statement of source.statements)
    if (ts.isClassDeclaration(statement)) readClass(statement, found);
}

/** The `.ts` files under a folder of the working tree. */
function filesOnDisk(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesOnDisk(path);
    return entry.isFile() && entry.name.endsWith(".ts") && statSync(path).size <= MAX_BYTES
      ? [path]
      : [];
  });
}

/** `suite-policy:<suite>` → the node its target is, from the text of the tree at `ref`, or of the working tree under `root`. */
export function baseSuiteNodesOf(input: {
  readonly cwd: string;
  readonly root: string;
  readonly ref: string | undefined;
  /** The project's folder from the top of the repository (`""` for the top); with a ref only. */
  readonly rootFromTop: string;
}): ReadonlyMap<string, readonly string[]> {
  const found: Found = { names: new Map(), targets: new Map() };
  try {
    if (input.ref === undefined) {
      for (const file of filesOnDisk(input.root)) readFile(readFileSync(file, "utf8"), found);
    } else {
      const prefix = input.rootFromTop === "" ? "" : `${input.rootFromTop}/`;
      const listed = runTrustedGit(input.cwd, [
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "--full-tree",
        input.ref,
      ]);
      for (const file of listed.split("\0")) {
        if (!file.endsWith(".ts") || !file.startsWith(prefix)) continue;
        if (file.split("/").some((part) => SKIPPED.has(part))) continue;
        readFile(runTrustedGit(input.cwd, ["show", `${input.ref}:${file}`]), found);
      }
    }
  } catch {
    // nothing readable is nothing resolved: a scope that names nodes then fails closed
    return new Map();
  }
  return new Map(
    [...found.targets].flatMap(([suite, target]) => {
      const name = found.names.get(target);
      return name === undefined || name === null
        ? []
        : [[`suite-policy:${suite}`, [name]] as const];
    }),
  );
}

/** The nodes of the base's suites for the gate: from the tree at `ref`, else from the working tree under `root`. */
export const baseNodesForGate = (
  context: Pick<CommandContext, "io">,
  ref: string | undefined,
  root: string,
): ReadonlyMap<string, readonly string[]> =>
  baseSuiteNodesOf({
    cwd: context.io.cwd,
    root,
    ref,
    rootFromTop: ref === undefined ? "" : fromTop(context.io.cwd, root),
  });
