import ts from "typescript";
import { present } from "../../analysis/present.js";
import { frameworkImportOf } from "../../analysis/components.js";

/**
 * What the source says of a suite or a judge without running it (#1467): the literal options of a decorator, the shape of a
 * `cases` array, the files a prompt or a case names. Anything that is not a plain literal is `undefined` — the caller then
 * falls back to a digest of the whole class, which is the safe side — or a problem.
 */

/** An expression without the casts that carry no value (`as const`, `satisfies`, parentheses). */
export function unwrapped(expression: ts.Expression): ts.Expression {
  if (
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isParenthesizedExpression(expression)
  )
    return unwrapped(expression.expression);
  return expression;
}

/** The text of a string literal; none for anything else (a template with a hole, a name, a call). */
export const stringOf = (expression: ts.Expression | undefined): string | undefined => {
  const inner = expression === undefined ? undefined : unwrapped(expression);
  return inner !== undefined && ts.isStringLiteralLike(inner) ? inner.text : undefined;
};

/** The name a property is written with, when it is a plain identifier or a string. */
function nameOfProperty(property: ts.ObjectLiteralElementLike): string | undefined {
  const { name } = property as { name?: ts.PropertyName };
  if (name === undefined) return undefined;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/** The element of an object literal written under `name`, whatever its form. */
export const propertyOf = (
  options: ts.ObjectLiteralExpression,
  name: string,
): ts.ObjectLiteralElementLike | undefined =>
  options.properties.find((one) => nameOfProperty(one) === name);

/** The value written under `name`: `undefined` when there is no such property or it is a shorthand, a method or an accessor. */
export const valueOf = (
  options: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | undefined => {
  const found = propertyOf(options, name);
  return found !== undefined && ts.isPropertyAssignment(found) ? found.initializer : undefined;
};

/** Whether the keys of an object literal are not all written out: a spread, or a computed name. */
export const hasUnwrittenKeys = (options: ts.ObjectLiteralExpression): boolean =>
  options.properties.some(
    (one) => ts.isSpreadAssignment(one) || ts.isComputedPropertyName(one.name),
  );

/** The object literal a decorator is called with; none for any other form. */
export function decoratorOptionsOf(
  decorator: ts.Decorator,
): ts.ObjectLiteralExpression | undefined {
  const call = decorator.expression;
  if (!ts.isCallExpression(call)) return undefined;
  const [first] = call.arguments;
  const inner = first === undefined ? undefined : unwrapped(first);
  return inner !== undefined && ts.isObjectLiteralExpression(inner) ? inner : undefined;
}

/** One case written out in the source. */
export interface InlineCase {
  readonly name: string;
  readonly node: ts.Expression;
}

/** The object literal of a case: `{ … }` or `evalCase({ … })`. */
function caseObjectOf(element: ts.Expression): ts.ObjectLiteralExpression | undefined {
  const inner = unwrapped(element);
  if (ts.isObjectLiteralExpression(inner)) return inner;
  if (!ts.isCallExpression(inner) || !ts.isIdentifier(inner.expression)) return undefined;
  if (inner.arguments.length !== 1) return undefined;
  const object = unwrapped(present(inner.arguments[0]));
  return ts.isObjectLiteralExpression(object) &&
    frameworkImportOf(inner.getSourceFile(), inner.expression.text) === "evalCase"
    ? object
    : undefined;
}

/** The case a source element is: its literal name; none when the element is not written out plainly. */
function inlineCaseOf(element: ts.Expression): InlineCase | undefined {
  const object = caseObjectOf(element);
  if (object === undefined || hasUnwrittenKeys(object)) return undefined;
  const name = stringOf(valueOf(object, "name"));
  const names = object.properties.filter((one) => nameOfProperty(one) === "name");
  return name === undefined || names.length !== 1 ? undefined : { name, node: element };
}

/**
 * The cases of a suite, when each is written out in the source: an array of `{ name: "…", … }` or `evalCase({ name: "…", … })`
 * with no spread and no computed name, and no two of one name. `undefined` for any other form (a call that builds the array, a
 * spread, a name that is not a literal): the cases are then dynamic.
 */
export function inlineCasesOf(
  options: ts.ObjectLiteralExpression,
): readonly InlineCase[] | undefined {
  if (hasUnwrittenKeys(options)) return undefined;
  const written = propertyOf(options, "cases");
  if (written === undefined) return [];
  const list = ts.isPropertyAssignment(written) ? unwrapped(written.initializer) : undefined;
  if (list === undefined || !ts.isArrayLiteralExpression(list)) return undefined;
  const found = list.elements.map((one) =>
    ts.isSpreadElement(one) ? undefined : inlineCaseOf(one),
  );
  const cases = found.flatMap((one) => (one === undefined ? [] : [one]));
  const names = new Set(cases.map((one) => one.name));
  return cases.length === found.length && names.size === cases.length ? cases : undefined;
}

/** The paths a case gives to `fileFrom("…")`, and whether one is not a literal. */
export function fileFromOf(node: ts.Node): {
  readonly paths: readonly string[];
  readonly dynamic: boolean;
} {
  const paths: string[] = [];
  let dynamic = false;
  const visit = (one: ts.Node): void => {
    if (
      ts.isCallExpression(one) &&
      ts.isIdentifier(one.expression) &&
      one.expression.text === "fileFrom"
    ) {
      const path = stringOf(one.arguments[0]);
      if (path === undefined) dynamic = true;
      else paths.push(path);
    }
    ts.forEachChild(one, visit);
  };
  visit(node);
  return { paths, dynamic };
}

const isPromptPath = (text: string): boolean =>
  /^(\.\/|\.\.\/|\/)/.test(text) && !text.includes("\n");

/** The prompt files of the elements of a list, in order; none when one of them is not written out. */
function promptListOf(elements: readonly ts.Expression[]): readonly string[] | undefined {
  const files: string[] = [];
  for (const one of elements) {
    const each = ts.isSpreadElement(one) ? undefined : promptFilesOf(one);
    if (each === undefined) return undefined;
    files.push(...each);
  }
  return files;
}

/** Whether an expression is `inline("…")` or the tag of a template, the framework's: a text with no file. */
function isInlineText(expression: ts.Expression): boolean {
  const callee = ts.isCallExpression(expression)
    ? expression.expression
    : ts.isTaggedTemplateExpression(expression)
      ? expression.tag
      : undefined;
  return (
    callee !== undefined &&
    ts.isIdentifier(callee) &&
    frameworkImportOf(expression.getSourceFile(), callee.text) === "inline"
  );
}

/**
 * The prompt files a judge's `prompt` names, as written: a path, an `inline(…)` text (no file), or a list of those.
 * `undefined` for a prompt that is not written out (a constant, a call): its files cannot be told.
 */
export function promptFilesOf(expression: ts.Expression): readonly string[] | undefined {
  const inner = unwrapped(expression);
  if (ts.isStringLiteralLike(inner)) return isPromptPath(inner.text) ? [inner.text] : [];
  if (ts.isArrayLiteralExpression(inner)) return promptListOf(inner.elements);
  return isInlineText(inner) ? [] : undefined;
}
