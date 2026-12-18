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
const NODE_DECORATORS: ReadonlySet<string | undefined> = new Set(["Agent", "Router"]);
/** No source file this big is a suite or a component. */
const MAX_BYTES = 1_000_000;

/** Where the text is read from: the working tree under a folder, or — with a ref — the tree of that ref in git. */
export type SuiteSource =
  | { readonly root: string; readonly ref?: undefined }
  | {
      readonly root: string;
      readonly ref: string;
      readonly cwd: string;
      /** The project's folder from the top of the repository (`""` for the top). */
      readonly rootFromTop: string;
    };

/** What the files say: the name each node class is declared with (`null` when two are alike), and the class each suite targets. */
interface Found {
  readonly names: Map<string, string | null>;
  readonly targets: Map<string, string>;
}

/** The name of the function a decorator calls, when it is called by a plain name: `@Agent({ … })`. */
function calleeOf(decorator: ts.Decorator): string | undefined {
  const call = decorator.expression;
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression)
    ? call.expression.text
    : undefined;
}

/** A suite's `target`, when it is written as a plain name: `@EvalSuite({ name, target: RefundAgent })`. */
function readSuite(name: string, options: ts.ObjectLiteralExpression, found: Found): void {
  const target = valueOf(options, "target");
  const inner = target === undefined ? undefined : unwrapped(target);
  if (inner !== undefined && ts.isIdentifier(inner)) found.targets.set(name, inner.text);
}

/** What one decorator says: a suite's target by the suite's name, or a node class's name. */
function readDecorator(decorator: ts.Decorator, className: string, found: Found): void {
  const callee = calleeOf(decorator);
  const options = decoratorOptionsOf(decorator);
  if (options === undefined) return;
  const name = stringOf(valueOf(options, "name"));
  if (name === undefined) return;
  if (callee === "EvalSuite") readSuite(name, options, found);
  if (NODE_DECORATORS.has(callee))
    found.names.set(className, found.names.has(className) ? null : name);
}

type NamedClass = ts.ClassDeclaration & { readonly name: ts.Identifier };

const isNamedClass = (statement: ts.Statement): statement is NamedClass =>
  ts.isClassDeclaration(statement) && statement.name !== undefined;

/** Reads one file: node classes by class name (`null` when two are alike), suites by name. */
function readFile(file: string, text: string): Found {
  const found: Found = { names: new Map(), targets: new Map() };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  for (const statement of source.statements.filter(isNamedClass))
    for (const decorator of ts.getDecorators(statement) ?? [])
      readDecorator(decorator, statement.name.text, found);
  return found;
}

/** What several files say together: a class name two of them declare is alike for none. */
function merged(files: readonly Found[]): Found {
  const all: Found = { names: new Map(), targets: new Map() };
  for (const one of files) {
    for (const [className, name] of one.names)
      all.names.set(className, all.names.has(className) || name === null ? null : name);
    for (const [suite, target] of one.targets) all.targets.set(suite, target);
  }
  return all;
}

/** The `.ts` files under a folder of the working tree. */
function filesOnDisk(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (SKIPPED.has(entry.name)) return [];
    if (entry.isDirectory()) return filesOnDisk(path);
    return entry.isFile() && entry.name.endsWith(".ts") && statSync(path).size <= MAX_BYTES
      ? [path]
      : [];
  });
}

/** The text of every `.ts` file of the source, by its name; throws when one cannot be read. */
function textsOf(source: SuiteSource): readonly (readonly [string, string])[] {
  if (source.ref === undefined)
    return filesOnDisk(source.root).map((file) => [file, readFileSync(file, "utf8")] as const);
  const prefix = source.rootFromTop === "" ? "" : `${source.rootFromTop}/`;
  const listed = runTrustedGit(source.cwd, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    "--full-tree",
    source.ref,
  ]);
  return listed
    .split("\0")
    .filter((file) => file.endsWith(".ts") && file.startsWith(prefix))
    .filter((file) => !file.split("/").some((part) => SKIPPED.has(part)))
    .map((file) => [file, runTrustedGit(source.cwd, ["show", `${source.ref}:${file}`])] as const);
}

/** `suite-policy:<suite>` → the node its target is, from the text of the source; nothing at all when the text cannot be read. */
export function baseSuiteNodesOf(source: SuiteSource): ReadonlyMap<string, readonly string[]> {
  let files: readonly Found[];
  try {
    files = textsOf(source).map(([file, text]) => readFile(file, text));
  } catch {
    // nothing readable, or a file the parser cannot take (a stack of ten thousand brackets), is nothing resolved: a scope that
    // names nodes then fails closed, and none of what was read before it counts
    return new Map();
  }
  const found = merged(files);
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
  baseSuiteNodesOf(
    ref === undefined
      ? { root }
      : { root, ref, cwd: context.io.cwd, rootFromTop: fromTop(context.io.cwd, root) },
  );
