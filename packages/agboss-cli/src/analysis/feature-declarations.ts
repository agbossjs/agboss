import ts from "typescript";
import { componentsOf, type SourceComponent } from "./components.js";
import { importsOf } from "./module-graph.js";
import type { SourceProject } from "./source-project.js";

/**
 * `[feature-set.not-declared]` found in the source (#1703): a `decide({ features: <set> })` of a file a workflow
 * reaches, whose set is a `defineFeatures` / `joinFeatures` constant (or a `.pick(…)` of one) that the workflow's
 * `@Workflow({ features: [...] })` does not list. Every workflow, a child too, declares its own sets; a parent's list
 * is not inherited. A set that cannot be followed to its constant (an argument, a property) is not seen here: the run
 * refuses it. A workflow whose `features` is not an array literal is not checked.
 */

/** One `decide({ features })` whose set its workflow does not declare. */
export interface UndeclaredFeatures {
  readonly file: string;
  readonly line: number;
  readonly workflow: string;
  /** The set as written at the call. */
  readonly set: string;
}

const BUILDERS = new Set(["defineFeatures", "joinFeatures"]);

const callNameOf = (node: ts.Expression): string | undefined =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? node.expression.text : undefined;

/** The symbol a name stands for, an import followed to what it imports. */
function symbolOf(project: SourceProject, node: ts.Identifier): ts.Symbol | undefined {
  const symbol = project.checker.getSymbolAtLocation(node);
  const isAlias = ((symbol?.flags ?? 0) & ts.SymbolFlags.Alias) !== 0;
  return symbol !== undefined && isAlias ? project.checker.getAliasedSymbol(symbol) : symbol;
}

/** The constant a name stands for when it holds a set built here, or something that leads to one. */
function rootOfName(
  project: SourceProject,
  node: ts.Identifier,
  depth: number,
): ts.Symbol | undefined {
  const symbol = symbolOf(project, node);
  const declaration = symbol?.valueDeclaration;
  const init =
    declaration !== undefined && ts.isVariableDeclaration(declaration)
      ? declaration.initializer
      : undefined;
  if (init === undefined) return undefined;
  const builder = callNameOf(init);
  return builder !== undefined && BUILDERS.has(builder) ? symbol : rootOf(project, init, depth + 1);
}

/** The constant a set expression comes from: itself when built here, through a `.pick(…)` or a constant that holds one. */
function rootOf(project: SourceProject, node: ts.Expression, depth = 0): ts.Symbol | undefined {
  if (depth > 8) return undefined;
  if (ts.isParenthesizedExpression(node)) return rootOf(project, node.expression, depth + 1);
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const isPick = ts.isPropertyAccessExpression(callee) && callee.name.text === "pick";
    return isPick ? rootOf(project, callee.expression, depth + 1) : undefined;
  }
  return ts.isIdentifier(node) ? rootOfName(project, node, depth) : undefined;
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
  const [request] = node.arguments;
  if (request === undefined || !ts.isObjectLiteralExpression(request)) return undefined;
  return propertyOf(request, "features");
}

/** The `decide({ features })` calls of a file whose set is followed to its constant. */
function asksIn(
  project: SourceProject,
  file: string,
): { node: ts.Node; root: ts.Symbol; text: string }[] {
  const source = project.sourceFile(file);
  if (!source?.text.includes("features")) return [];
  const found: { node: ts.Node; root: ts.Symbol; text: string }[] = [];
  const visit = (node: ts.Node): void => {
    const property = featuresOf(node);
    const root = property === undefined ? undefined : rootOf(project, property.initializer);
    if (property !== undefined && root !== undefined)
      found.push({ node: property, root, text: property.initializer.getText(source) });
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
      if (edge.target.kind !== "project" || !isRuntime) continue;
      const { path } = edge.target;
      if (!seen.includes(path) && !others.has(path)) seen.push(path);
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
  const workflowFiles = new Set(workflows.map((one) => one.file));
  return workflows.flatMap((workflow) => {
    const declared = declaredBy(project, workflow);
    if (declared === undefined) return [];
    const others = new Set([...workflowFiles].filter((file) => file !== workflow.file));
    return filesOf(project, workflow, others).flatMap((file) =>
      asksIn(project, file)
        .filter((ask) => !declared.has(ask.root))
        .map((ask) => ({
          file,
          line:
            (project.sourceFile(file)?.getLineAndCharacterOfPosition(ask.node.getStart()).line ??
              0) + 1,
          workflow: workflow.className,
          set: ask.text,
        })),
    );
  });
}
