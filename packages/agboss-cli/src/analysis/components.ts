import { COMPONENT_DECORATORS, type ComponentDecoratorName } from "@agboss/core/internal";
import ts from "typescript";
import { present } from "./present.js";
import type { SourceProject } from "./source-project.js";

/**
 * The component classes of a project, found in its source (#997, wave 1a): a class decorated with a
 * framework component decorator, told by where the decorator is imported from — `@agboss/core` or one
 * of its entries — not by its spelling, so `import { Tool as T }` and `import * as agboss` count and
 * a project's own `@Tool` does not.
 */

const NAMES: ReadonlySet<string | undefined> = new Set(COMPONENT_DECORATORS);

/** One component class of the project. */
export interface SourceComponent {
  /** The file, POSIX relative to the project root. */
  readonly file: string;
  /** The class name; `default` for an anonymous default export. */
  readonly className: string;
  /** The framework decorator that makes it a component. */
  readonly decorator: ComponentDecoratorName;
  readonly declaration: ts.ClassDeclaration;
  /** The decorator as written. */
  readonly decoratorNode: ts.Decorator;
}

/** Whether a module specifier names the framework or one of its entries. */
export const isFramework = (specifier: string): boolean =>
  specifier === "@agboss/core" || specifier.startsWith("@agboss/core/");

/** What a file imports from the framework: local name → the name exported, and the namespace locals. */
interface FrameworkImports {
  readonly named: ReadonlyMap<string, string>;
  readonly namespaces: ReadonlySet<string>;
}

/** Records what one import declaration of the framework binds. */
function bind(
  bindings: ts.NamedImportBindings | undefined,
  into: FrameworkImports & { named: Map<string, string>; namespaces: Set<string> },
): void {
  if (bindings !== undefined && ts.isNamespaceImport(bindings))
    into.namespaces.add(bindings.name.text);
  if (bindings !== undefined && ts.isNamedImports(bindings))
    for (const one of bindings.elements)
      into.named.set(one.name.text, (one.propertyName ?? one.name).text);
}

const isFrameworkImport = (statement: ts.Statement): statement is ts.ImportDeclaration =>
  ts.isImportDeclaration(statement) &&
  ts.isStringLiteral(statement.moduleSpecifier) &&
  isFramework(statement.moduleSpecifier.text);

const FRAMEWORK_IMPORTS = new WeakMap<ts.SourceFile, FrameworkImports>();

function frameworkImportsOf(file: ts.SourceFile): FrameworkImports {
  const cached = FRAMEWORK_IMPORTS.get(file);
  if (cached !== undefined) return cached;
  const found = { named: new Map<string, string>(), namespaces: new Set<string>() };
  for (const statement of file.statements.filter(isFrameworkImport))
    bind(statement.importClause?.namedBindings, found);
  FRAMEWORK_IMPORTS.set(file, found);
  return found;
}

/** The name a decorator expression imports from the framework (any name), told by the import; undefined for none. */
function frameworkNameOf(expression: ts.Expression, imports: FrameworkImports): string | undefined {
  const callee = ts.isCallExpression(expression) ? expression.expression : expression;
  if (ts.isIdentifier(callee)) return imports.named.get(callee.text);
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression))
    return imports.namespaces.has(callee.expression.text) ? callee.name.text : undefined;
  return undefined;
}

/** The framework decorator a decorator expression names, if it is one. */
function decoratorNameOf(
  expression: ts.Expression,
  imports: FrameworkImports,
): ComponentDecoratorName | undefined {
  const name = frameworkNameOf(expression, imports);
  return NAMES.has(name) ? (name as ComponentDecoratorName) : undefined;
}

/** The framework name one decorator of a class in its file imports; undefined for a decorator that is not the framework's. */
export function frameworkDecoratorName(
  decorator: ts.Decorator,
  file: ts.SourceFile = decorator.getSourceFile(),
): string | undefined {
  return frameworkNameOf(decorator.expression, frameworkImportsOf(file));
}

/**
 * The framework class a class extends (`extends FileRedactor`, or `agboss.FileRedactor` through a namespace import), told
 * by the import, not by the spelling; undefined for a class that extends nothing of the framework (#1459, decision 61).
 */
export function frameworkBaseOf(declaration: ts.ClassDeclaration): string | undefined {
  const extending = declaration.heritageClauses?.find(
    (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
  );
  // a clause of `extends` has its type
  return extending === undefined
    ? undefined
    : frameworkNameOf(
        present(extending.types[0]).expression,
        frameworkImportsOf(declaration.getSourceFile()),
      );
}

/** The framework name a callee expression is (`toolCall`, `core.toolCall` through a namespace import), told by the import; undefined for any other. */
export function frameworkCalleeName(expression: ts.Expression): string | undefined {
  // a callee that is itself a call (`toolCall(X)(Y)`) is no name of the framework: what it returns is not a helper
  return ts.isCallExpression(expression)
    ? undefined
    : frameworkNameOf(expression, frameworkImportsOf(expression.getSourceFile()));
}

/** What the file imports from the framework: the names a local identifier stands for. */
export function frameworkImportOf(file: ts.SourceFile, local: string): string | undefined {
  return frameworkImportsOf(file).named.get(local);
}

/** The component classes of one source file: top-level classes, in the order written. */
function componentsOfFile(path: string, file: ts.SourceFile): SourceComponent[] {
  const imports = frameworkImportsOf(file);
  const found: SourceComponent[] = [];
  // Stryker disable next-line MethodExpression: a statement that is no class has no decorators (`getDecorators` gives none), so no component: the filter only gives the loop its type
  for (const declaration of file.statements.filter(ts.isClassDeclaration))
    for (const decoratorNode of ts.getDecorators(declaration) ?? []) {
      const decorator = decoratorNameOf(decoratorNode.expression, imports);
      if (decorator !== undefined)
        found.push({
          file: path,
          className: declaration.name?.text ?? "default",
          decorator,
          declaration,
          decoratorNode,
        });
    }
  return found;
}

/** Every component class of the project, by file then by position. */
export function componentsOf(project: SourceProject): readonly SourceComponent[] {
  return project.files.flatMap((path) => componentsOfFile(path, present(project.sourceFile(path))));
}
