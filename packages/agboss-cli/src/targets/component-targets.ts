import ts from "typescript";
import { componentsOf } from "../analysis/components.js";
import type { SourceProject } from "../analysis/source-project.js";
import { closestName } from "../cli/did-you-mean.js";
import { CliError } from "../cli/errors.js";

/**
 * The targets of the Day-2 commands (#1625): a component or workflow of the project named the way a person or an
 * agent names it — by its kebab-case `name`, its class name or its source file — read from the source, nothing run.
 */

/** One component class and every name it answers to. */
export interface ComponentTarget {
  readonly file: string;
  readonly className: string;
  /** The decorator's `name` literal, else the class name in kebab-case. */
  readonly name: string;
  /** The framework decorator: `Agent`, `Tool`, `Workflow`, ... */
  readonly decorator: string;
  readonly declaration: ts.ClassDeclaration;
  readonly decoratorNode: ts.Decorator;
}

/** `BillingAgent` → `billing-agent`. */
export const kebabOf = (className: string): string =>
  className
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();

/** The `name: "..."` literal of a decorator's object argument; undefined when it has none. */
export function nameLiteralOf(decorator: ts.Decorator): ts.StringLiteralLike | undefined {
  const call = decorator.expression;
  if (!ts.isCallExpression(call)) return undefined;
  const argument = call.arguments[0];
  if (argument === undefined || !ts.isObjectLiteralExpression(argument)) return undefined;
  for (const property of argument.properties)
    if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === "name" &&
      ts.isStringLiteralLike(property.initializer)
    )
      return property.initializer;
  return undefined;
}

/** Every component class of the project with the names it answers to, by file then position. */
export const targetsOf = (project: SourceProject): readonly ComponentTarget[] =>
  componentsOf(project).map((one) => ({
    file: one.file,
    className: one.className,
    name: nameLiteralOf(one.decoratorNode)?.text ?? kebabOf(one.className),
    decorator: one.decorator,
    declaration: one.declaration,
    decoratorNode: one.decoratorNode,
  }));

/** The targets a name, a class name or a project path (POSIX, from the root) selects. */
export const matchesOf = (
  all: readonly ComponentTarget[],
  typed: string,
): readonly ComponentTarget[] => {
  const path = typed.split("\\").join("/").replace(/^\.\//, "");
  return all.filter((one) => one.name === typed || one.className === typed || one.file === path);
};

/**
 * The one target of `typed`: a `usage` error with the closest name when none, and one that lists the files when
 * several components of the project answer to it (`--workflow` or the file picks one).
 */
export function singleTarget(
  all: readonly ComponentTarget[],
  typed: string,
  code: string,
  ofFile?: string,
): ComponentTarget {
  const found = matchesOf(all, typed).filter((one) => ofFile === undefined || one.file === ofFile);
  const only = found.length === 1 ? found[0] : undefined;
  if (only !== undefined) return only;
  if (found.length === 0) {
    const closest = closestName(
      typed,
      all.flatMap((one) => [one.name, one.className]),
    );
    throw new CliError("usage", code, `no component or workflow of the project is named ${typed}`, {
      ...(closest === undefined
        ? {}
        : { hint: `Did you mean "${closest}"?`, details: { closest } }),
    });
  }
  throw new CliError(
    "usage",
    "target.ambiguous",
    `${typed} names ${String(found.length)} components`,
    {
      hint: "name the source file instead",
      details: { files: found.map((one) => one.file) },
    },
  );
}
