import { ComponentKind } from "@agboss/core";
import type { ComponentDecoratorName } from "@agboss/core/internal";
import ts from "typescript";
import { frameworkImportOf } from "./components.js";
import type { SourceProject } from "./source-project.js";
import { KIND_OF_DECORATOR, SUBCLASS_KINDS, TIER_OF_KIND } from "./test-tiers.js";

/**
 * What the test contract asks of a component (#997): the candidates — the classes decorated as a
 * component, and the subclasses of the abstract framework classes — their kind, and whether the
 * class has code of its own that a test could exercise.
 */

/** Whether a class declares a method or a function-valued property of its own (the constructor aside). */
export const hasMethod = (declaration: ts.ClassDeclaration): boolean =>
  declaration.members.some(
    (member) =>
      ts.isMethodDeclaration(member) ||
      ts.isGetAccessorDeclaration(member) ||
      ts.isSetAccessorDeclaration(member) ||
      (ts.isPropertyDeclaration(member) &&
        member.initializer !== undefined &&
        (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))),
  );

/** The option keys of a decorator's object literal. */
function optionsOf(decorator: ts.Decorator): ReadonlyMap<string, ts.Expression> {
  const options = new Map<string, ts.Expression>();
  const call = decorator.expression;
  const [first] = ts.isCallExpression(call) ? call.arguments : [];
  if (first !== undefined && ts.isObjectLiteralExpression(first))
    for (const property of first.properties)
      if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name))
        options.set(property.name.text, property.initializer);
  return options;
}

/** Whether a plain agent: no tools, knowledge, judges, custom guardrails or policies, memory, files, structured output. */
export function agentNeedsTestAgent(component: Candidate): boolean {
  const options =
    component.decoratorNode === undefined
      ? new Map<string, ts.Expression>()
      : optionsOf(component.decoratorNode);
  return [
    "tools",
    "rag",
    "judges",
    "guardrails",
    "piiPolicies",
    "toolInterceptors",
    "memory",
    "files",
    "output",
  ].some((key) => {
    const value = options.get(key);
    return (
      value !== undefined && !(ts.isArrayLiteralExpression(value) && value.elements.length === 0)
    );
  });
}

/** A component the coverage looks at: a decorated class, or a subclass of an abstract framework class (no decorator). */
export interface Candidate {
  readonly file: string;
  readonly className: string;
  /** The decorator's name, or the abstract class's (`FileRedactor`). */
  readonly decorator: string;
  readonly declaration: ts.ClassDeclaration;
  readonly decoratorNode?: ts.Decorator;
}

/** The framework class a declaration extends, by what its file imports; undefined for another base. */
function extendedFrameworkClass(
  declaration: ts.ClassDeclaration,
  file: ts.SourceFile,
): string | undefined {
  const base = declaration.heritageClauses?.find(
    (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
  )?.types[0]?.expression;
  return base !== undefined && ts.isIdentifier(base)
    ? frameworkImportOf(file, base.text)
    : undefined;
}

/** The subclasses of an abstract framework class one file declares. */
function subclassesIn(path: string, file: ts.SourceFile): Candidate[] {
  return file.statements.filter(ts.isClassDeclaration).flatMap((declaration) => {
    const extended = extendedFrameworkClass(declaration, file);
    return extended === undefined || SUBCLASS_KINDS[extended] === undefined
      ? []
      : [
          {
            file: path,
            className: declaration.name?.text ?? "default",
            decorator: extended,
            declaration,
          },
        ];
  });
}

/** A class that extends `FileRedactor` / `FileTranscriber` of the framework, found in the reached files. */
export function subclassComponents(project: SourceProject, files: readonly string[]): Candidate[] {
  return files.flatMap((path) => {
    const file = project.sourceFile(path);
    return file === undefined ? [] : subclassesIn(path, file);
  });
}

export const kindOf = (component: Candidate): ComponentKind =>
  SUBCLASS_KINDS[component.decorator] ??
  KIND_OF_DECORATOR[component.decorator as ComponentDecoratorName];

export const lineOf = (component: Candidate): number =>
  component.declaration
    .getSourceFile()
    .getLineAndCharacterOfPosition(component.declaration.getStart()).line + 1;

/** Whether a component needs a test at all: by its kind's tier. */
export const needsTest = (component: Candidate): boolean => {
  const tier = TIER_OF_KIND[kindOf(component)];
  return tier === "declarative"
    ? false
    : tier === "conditional"
      ? hasMethod(component.declaration)
      : true;
};
