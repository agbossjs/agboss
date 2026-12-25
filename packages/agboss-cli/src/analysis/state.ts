import { LIFECYCLE_HOOKS } from "@agboss/core/internal";
import ts from "typescript";
import { closureOfStatement } from "./closure.js";
import { decoratorNamed } from "./effects/declared.js";
import type { SourceComponent } from "./components.js";
import { writesIn, type Write } from "./writes.js";
import type { SourceProject } from "./source-project.js";

/**
 * The state a component keeps between calls (#1460, on the source analysis of #997): another
 * instance may continue an execution after a pause or a takeover, so a component keeps none. Three
 * kinds are found, each from the source alone:
 *
 * - `instance-field` — a field of the instance written or changed in place (`this.seen.add(id)`,
 *   `this.n++`) outside the constructor and the lifecycle hooks;
 * - `static-field` — a static field that is not `readonly`, or a `readonly` one changed in place;
 * - `module-binding` — a module-level `let`, or a module-level collection or object changed in
 *   place, by the component or by any in-project code it reaches (its closure, #997): moving
 *   `const cache = new Map()` into a helper module does not hide it.
 *
 * What stays fine: a field that holds an injected dependency or a constant (it is not written),
 * and another component's own state, which that component's own check reports.
 */

/** The kinds of state. */
export type StateKind = "instance-field" | "static-field" | "module-binding";

/** One piece of state a component keeps. */
export interface StateFinding {
  readonly kind: StateKind;
  /** The field (`seen`), the static (`Counter.count`) or the module-level name (`cache`). */
  readonly name: string;
  readonly component: SourceComponent;
  /** Where it is written (or, for a mutable static, declared): the project file and the 1-based line. */
  readonly file: string;
  readonly line: number;
  /** The function or method that writes it, when it is not the component's own. */
  readonly writer: string | undefined;
}

/** The container's lifecycle hooks: a field set only there is wired once, before or after the work. */
const LIFECYCLE_HOOK_NAMES: ReadonlySet<string> = new Set(LIFECYCLE_HOOKS);

const isStatic = (node: ts.Node): boolean =>
  (ts.getModifiers(node as ts.HasModifiers) ?? []).some(
    (one) => one.kind === ts.SyntaxKind.StaticKeyword,
  );

/** A function with a `this` of its own: what a write inside it says nothing of the instance. */
const hasOwnThis = (node: ts.Node): boolean =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isClassDeclaration(node) ||
  ts.isClassExpression(node);

function findingAt(
  project: SourceProject,
  component: SourceComponent,
  kind: StateKind,
  name: string,
  node: ts.Node,
  writer?: string,
): StateFinding {
  const file = node.getSourceFile();
  const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  return { kind, name, component, file: project.pathOf(file) ?? file.fileName, line, writer };
}

type Named = ts.FunctionDeclaration | ts.MethodDeclaration | ts.VariableDeclaration;

const isNamed = (node: ts.Node): node is Named =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  (ts.isVariableDeclaration(node) && node.initializer !== undefined);

/** The name of the function, method or function-valued constant a node is written in. */
const enclosingName = (node: ts.Node): string | undefined =>
  ts.findAncestor(node, isNamed)?.name?.getText();

/** The body of a method or an accessor that runs after construction: not a lifecycle hook of the instance. */
function methodBody(
  member: ts.MethodDeclaration | ts.AccessorDeclaration,
  wantStatic: boolean,
): readonly ts.Node[] {
  const hook =
    !wantStatic &&
    !ts.isComputedPropertyName(member.name) &&
    LIFECYCLE_HOOK_NAMES.has(member.name.getText());
  return hook || member.body === undefined ? [] : [member.body];
}

/** The body of an arrow-function or function-expression field. */
function fieldBody(member: ts.ClassElement): readonly ts.Node[] {
  const initial = ts.isPropertyDeclaration(member) ? member.initializer : undefined;
  const isFunction =
    initial !== undefined && (ts.isArrowFunction(initial) || ts.isFunctionExpression(initial));
  return isFunction ? [initial.body] : [];
}

/** The bodies of the class's members that run after construction: its methods, accessors and arrow-function fields. */
function runningCode(declaration: ts.ClassDeclaration, wantStatic: boolean): readonly ts.Node[] {
  return declaration.members.flatMap((member) => {
    if (isStatic(member) !== wantStatic || ts.isConstructorDeclaration(member)) return [];
    return ts.isMethodDeclaration(member) || ts.isAccessor(member)
      ? methodBody(member, wantStatic)
      : fieldBody(member);
  });
}

/** Writes into `this` in the code that runs after construction. */
function thisWrites(
  project: SourceProject,
  declaration: ts.ClassDeclaration,
  wantStatic: boolean,
): readonly Write[] {
  return runningCode(declaration, wantStatic).flatMap((body) =>
    writesIn(project, body, hasOwnThis).filter(
      (write) => write.root.kind === ts.SyntaxKind.ThisKeyword && write.member !== undefined,
    ),
  );
}

/** The instance fields written after construction, one finding per field. */
function instanceFindings(project: SourceProject, component: SourceComponent): StateFinding[] {
  return thisWrites(project, component.declaration, false).map((write) =>
    findingAt(project, component, "instance-field", write.member ?? "", write.node),
  );
}

/** A static field that is not `readonly`, or a `readonly` one changed in place. */
function staticFindings(project: SourceProject, component: SourceComponent): StateFinding[] {
  const { declaration } = component;
  const declared = declaration.members.filter(
    (member): member is ts.PropertyDeclaration =>
      ts.isPropertyDeclaration(member) &&
      isStatic(member) &&
      !(ts.getModifiers(member) ?? []).some((one) => one.kind === ts.SyntaxKind.ReadonlyKeyword),
  );
  const own = `${component.className}.`;
  return [
    ...declared.map((member) =>
      findingAt(project, component, "static-field", own + member.name.getText(), member),
    ),
    ...thisWrites(project, declaration, true).map((write) =>
      findingAt(project, component, "static-field", own + (write.member ?? ""), write.node),
    ),
  ];
}

/** Whether a declaration is a module-level `let`, `const` or `var` of a project file. */
const isModuleVariable = (project: SourceProject, declaration: ts.Declaration): boolean =>
  ts.isVariableDeclaration(declaration) &&
  ts.isVariableDeclarationList(declaration.parent) &&
  ts.isVariableStatement(declaration.parent.parent) &&
  ts.isSourceFile(declaration.parent.parent.parent) &&
  project.pathOf(declaration.parent.parent.parent) !== undefined;

const ROOT_DECLARATIONS = new WeakMap<SourceProject, Map<ts.Identifier, ts.Declaration | null>>();

/** The declaration an identifier written into stands for, through an import alias. */
function declarationOfRoot(
  project: SourceProject,
  root: ts.Identifier,
): ts.Declaration | undefined {
  let byRoot = ROOT_DECLARATIONS.get(project);
  if (byRoot === undefined) {
    byRoot = new Map();
    ROOT_DECLARATIONS.set(project, byRoot);
  }
  const cached = byRoot.get(root);
  if (cached !== undefined) return cached ?? undefined;
  const symbol = project.checker.getSymbolAtLocation(root);
  const target =
    symbol === undefined
      ? undefined
      : symbol.flags & ts.SymbolFlags.Alias
        ? project.checker.getAliasedSymbol(symbol)
        : symbol;
  const declaration = target?.declarations?.[0];
  byRoot.set(root, declaration ?? null);
  return declaration;
}

/** What a write by a function the component reaches is, when it is module-level or static state. */
function reachedFinding(
  project: SourceProject,
  component: SourceComponent,
  write: Write,
): StateFinding | undefined {
  if (!ts.isIdentifier(write.root)) return undefined;
  const declaration = declarationOfRoot(project, write.root);
  if (declaration === undefined) return undefined;
  const writer = enclosingName(write.node);
  if (isModuleVariable(project, declaration))
    return findingAt(project, component, "module-binding", write.root.text, write.node, writer);
  if (ts.isClassDeclaration(declaration) && write.member !== undefined)
    return findingAt(
      project,
      component,
      "static-field",
      `${write.root.text}.${write.member}`,
      write.node,
      writer,
    );
  return undefined;
}

/** The module-level and static state the component's closure writes. */
function reachedFindings(
  project: SourceProject,
  component: SourceComponent,
  isComponent: (statement: ts.Statement) => boolean,
): StateFinding[] {
  const closure = closureOfStatement(project, component.declaration, { boundary: isComponent });
  return closure.entries
    .filter((entry) => entry.via === "root" || !isComponent(entry.statement))
    .flatMap((entry) => writesIn(project, entry.statement))
    .flatMap((write) => reachedFinding(project, component, write) ?? []);
}

/** The state `component` keeps, each piece once (the first place it is written), in the order found. */
export function stateOf(
  project: SourceProject,
  component: SourceComponent,
  isComponent: (statement: ts.Statement) => boolean,
): readonly StateFinding[] {
  const seen = new Set<string>();
  return [
    ...instanceFindings(project, component),
    ...staticFindings(project, component),
    ...reachedFindings(project, component, isComponent),
  ].filter(({ kind, name }) => {
    if (seen.has(`${kind} ${name}`)) return false;
    seen.add(`${kind} ${name}`);
    return true;
  });
}

/**
 * Whether the component carries `@AllowInProcessState` (#1460, decision 79): the state it keeps —
 * its fields, its statics, the module-level state it or a helper it reaches writes — is reported
 * as the allowance (`describe` prints it), not as a problem. It lifts nothing else.
 */
export const allowsInProcessState = (component: SourceComponent): boolean =>
  decoratorNamed(component.declaration, "AllowInProcessState") !== undefined;
