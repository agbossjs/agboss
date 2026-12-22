import ts from "typescript";
import { componentsOf, type SourceComponent } from "./components.js";
import { importsOf } from "./module-graph.js";
import { present } from "./present.js";
import type { SourceProject } from "./source-project.js";

/**
 * `[feature-set.not-declared]` found in the source (#1703): a `decide({ features: <set> })` of a file a workflow
 * reaches, whose set is a `defineFeatures` / `joinFeatures` constant (or a `.pick(…)` of one) that the workflow's
 * `@Workflow({ features: [...] })` does not list. Every workflow, a child too, declares its own sets; a parent's list
 * is not inherited. A set that cannot be followed to its constant (an argument, a property) is not seen here: the run
 * refuses it. A workflow whose `features` is not an array literal of names is not checked.
 */

/** One `decide({ features })` whose set its workflow does not declare. */
export interface UndeclaredFeatures {
  readonly file: string;
  readonly line: number;
  readonly workflow: string;
  /** The set as written at the call. */
  readonly set: string;
}

/** The symbol a name stands for, an import followed to what it imports; none for a name that is declared nowhere. */
function symbolOf(project: SourceProject, node: ts.Node): ts.Symbol | undefined {
  const symbol = project.checker.getSymbolAtLocation(node);
  return symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias
    ? project.checker.getAliasedSymbol(symbol)
    : symbol;
}

/** The initializer of the variable a symbol declares; none for a parameter, a function, a `let` with none. */
function initializerOf(symbol: ts.Symbol): ts.Expression | undefined {
  const declaration = symbol.valueDeclaration;
  return declaration !== undefined && ts.isVariableDeclaration(declaration)
    ? declaration.initializer
    : undefined;
}

/** Whether an expression is a call of `defineFeatures` or `joinFeatures`. */
const isBuilderCall = (node: ts.Expression): boolean =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  ["defineFeatures", "joinFeatures"].includes(node.expression.text);

/** The set a `.pick(…)` call is made on; none for any other call. */
const pickedOn = (call: ts.CallExpression): ts.Expression | undefined =>
  ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "pick"
    ? call.expression.expression
    : undefined;

/**
 * The constant a set expression comes from: itself when built here, through a `.pick(…)`, a parenthesis or a
 * constant that holds one; `seen` stops a constant that leads back to itself.
 */
function rootOf(
  project: SourceProject,
  node: ts.Expression,
  seen: ReadonlySet<ts.Symbol> = new Set(),
): ts.Symbol | undefined {
  if (ts.isParenthesizedExpression(node)) return rootOf(project, node.expression, seen);
  if (ts.isCallExpression(node)) {
    const picked = pickedOn(node);
    return picked === undefined ? undefined : rootOf(project, picked, seen);
  }
  const symbol = symbolOf(project, node);
  if (symbol === undefined || seen.has(symbol)) return undefined;
  const init = initializerOf(symbol);
  if (init === undefined) return undefined;
  return isBuilderCall(init) ? symbol : rootOf(project, init, new Set([...seen, symbol]));
}

/** The property `name` of an object literal, when it has one. */
function propertyOf(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.PropertyAssignment | undefined {
  return object.properties.find(
    (one): one is ts.PropertyAssignment =>
      ts.isPropertyAssignment(one) && ts.isIdentifier(one.name) && one.name.text === name,
  );
}

/** The options a `@Workflow(…)` decorator was given, as an object literal (an `as` on it looked through). */
function optionsOf(workflow: SourceComponent): ts.ObjectLiteralExpression | undefined {
  const call = workflow.decoratorNode.expression;
  const written = ts.isCallExpression(call) ? call.arguments[0] : undefined;
  const options =
    written !== undefined && ts.isAsExpression(written) ? written.expression : written;
  return options !== undefined && ts.isObjectLiteralExpression(options) ? options : undefined;
}

/** The symbols `@Workflow({ features: [...] })` lists; undefined when the option is not an array literal of names. */
function declaredBy(project: SourceProject, workflow: SourceComponent): Set<ts.Symbol> | undefined {
  const options = optionsOf(workflow);
  if (options === undefined) return undefined;
  const list = propertyOf(options, "features")?.initializer;
  if (list === undefined) return new Set();
  if (!ts.isArrayLiteralExpression(list)) return undefined;
  const symbols = list.elements.map((one) =>
    ts.isIdentifier(one) ? symbolOf(project, one) : undefined,
  );
  return symbols.every((one) => one !== undefined) ? new Set(symbols) : undefined;
}

/** The `features` property of a `decide({ … })` call's request, when `node` is one. */
function featuresOf(node: ts.Node): ts.PropertyAssignment | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression))
    return undefined;
  if (node.expression.name.text !== "decide") return undefined;
  const request = node.arguments[0];
  return request !== undefined && ts.isObjectLiteralExpression(request)
    ? propertyOf(request, "features")
    : undefined;
}

/** One `decide({ features })` of a file whose set is followed to its constant. */
interface Ask {
  readonly node: ts.Node;
  readonly root: ts.Symbol;
  readonly text: string;
}

/** The `decide({ features })` calls of a source file whose set is followed to its constant. */
function asksIn(project: SourceProject, source: ts.SourceFile): Ask[] {
  const found: Ask[] = [];
  const visit = (node: ts.Node): void => {
    const property = featuresOf(node);
    if (property !== undefined) {
      const root = rootOf(project, property.initializer);
      if (root !== undefined)
        found.push({ node: property, root, text: property.initializer.getText(source) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The files a workflow reaches at run time, not going into another workflow's file: a child declares its own sets. */
function filesOf(
  project: SourceProject,
  workflow: SourceComponent,
  others: ReadonlySet<string>,
): string[] {
  const seen = [workflow.file];
  for (const current of seen) {
    for (const edge of importsOf(project, current)) {
      const isRuntime = edge.form === "static" || edge.form === "reexport";
      if (edge.target.kind === "project" && isRuntime) {
        const { path } = edge.target;
        if (!seen.includes(path) && !others.has(path)) seen.push(path);
      }
    }
  }
  return seen;
}

/** The asks of feature sets that their workflow does not declare. */
export function undeclaredFeaturesIn(
  project: SourceProject,
  reached?: ReadonlySet<string>,
): readonly UndeclaredFeatures[] {
  const workflows = componentsOf(project).filter(
    (one) => one.decorator === "Workflow" && (reached === undefined || reached.has(one.file)),
  );
  // a workflow's own file is walked from its start whatever this set says: it holds every workflow's
  const workflowFiles = new Set(workflows.map((one) => one.file));
  return workflows.flatMap((workflow) => {
    const declared = declaredBy(project, workflow);
    if (declared === undefined) return [];
    return filesOf(project, workflow, workflowFiles).flatMap((file) => {
      const source = present(project.sourceFile(file));
      return asksIn(project, source)
        .filter((ask) => !declared.has(ask.root))
        .map((ask) => ({
          file,
          line: source.getLineAndCharacterOfPosition(ask.node.getStart()).line + 1,
          workflow: workflow.className,
          set: ask.text,
        }));
    });
  });
}
