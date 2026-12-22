import { Decision, defineFeatures, type DecisionQuestion, type FeatureSet } from "@agboss/core";
import ts from "typescript";

/**
 * The feature sets a source file defines (#1703), read as data and never run: the arguments of
 * `defineFeatures({ group, tags, features: { id: Decision.boolean | choice | score(…) } })` are literals,
 * so what the file says is known without loading it — the version of each feature at any git ref
 * (`agboss features diff`), and the check that a builder reads no environment, no IO and no computed text.
 */

/** A defined set of a file, or what stopped it being read as data. */
export interface DefinedFeatures {
  readonly line: number;
  readonly set?: FeatureSet;
  /** Why the call is not literal data: each is a finding of `agboss check`. */
  readonly problems: readonly { readonly line: number; readonly message: string }[];
}

class NotLiteral extends Error {
  constructor(
    readonly node: ts.Node,
    message: string,
  ) {
    super(message);
  }
}

/** The name of the call that defines a set: what the source readers look for. */
export const DEFINE_FEATURES = "defineFeatures";

const keyOf = (name: ts.PropertyName): string => {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    return name.text;
  throw new NotLiteral(name, "a computed key");
};

/** The `key: value` properties of an object literal; a spread, a shorthand or a method is not literal. */
function entriesOf(node: ts.ObjectLiteralExpression): [string, ts.Expression][] {
  return node.properties.map((property) => {
    if (!ts.isPropertyAssignment(property))
      throw new NotLiteral(property, "a spread, a shorthand or a method");
    return [keyOf(property.name), property.initializer];
  });
}

/** The value of a literal expression; anything else is `NotLiteral`. */
function literalOf(node: ts.Expression): unknown {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return literalOf(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literalOf);
  if (ts.isObjectLiteralExpression(node))
    return Object.fromEntries(entriesOf(node).map(([key, value]) => [key, literalOf(value)]));
  // a template with a substitution, an identifier, a call, a number: not data the file states
  throw new NotLiteral(
    node,
    `${ts.SyntaxKind[node.kind]} is not literal data (no environment, IO or computed text at import)`,
  );
}

const NOT_A_FEATURE = "a feature is Decision.boolean, Decision.choice or Decision.score";

/** The builders of a feature by name, each over the framework's own. */
const BUILDERS = new Map<string, (instructions: string, second: unknown) => DecisionQuestion>([
  [
    "boolean",
    (instructions, second) =>
      Decision.boolean(instructions, second as { true: string; false: string } | undefined),
  ],
  [
    "choice",
    (instructions, second) =>
      Decision.choice(instructions, second as Record<string, string | null>),
  ],
  ["score", (instructions, second) => Decision.score(instructions, second as string[])],
]);

/** The builder and the arguments of a `Decision.<kind>(…)` call; none for anything else. */
function builderCallOf(node: ts.Expression) {
  const call = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (!ts.isCallExpression(call)) return undefined;
  const callee = call.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== "Decision"
  )
    return undefined;
  const build = BUILDERS.get(callee.name.text);
  return build === undefined ? undefined : { build, call };
}

/** One feature: a `Decision.<kind>(…)` call of literal arguments, built by the framework's own builder. */
function featureOf(node: ts.Expression): DecisionQuestion {
  const found = builderCallOf(node);
  if (found === undefined) throw new NotLiteral(node, NOT_A_FEATURE);
  const [instructions, second] = found.call.arguments.map(literalOf);
  if (typeof instructions !== "string")
    throw new NotLiteral(node, "the instructions are a text literal");
  try {
    return found.build(instructions, second);
  } catch (error) {
    // the framework's builders throw `Error`s of its own
    throw new NotLiteral(node, (error as Error).message);
  }
}

/** The set `defineFeatures(<options>)` makes, from the literal options. */
function setOf(options: ts.Expression): FeatureSet {
  if (!ts.isObjectLiteralExpression(options))
    throw new NotLiteral(options, "the options are an object literal");
  const found = new Map(entriesOf(options));
  const features = found.get("features");
  if (features === undefined || !ts.isObjectLiteralExpression(features))
    throw new NotLiteral(options, "features is an object literal of Decision builders");
  const literal = (key: string): unknown => {
    const node = found.get(key);
    return node === undefined ? undefined : literalOf(node);
  };
  const [group, tags] = [literal("group"), literal("tags")];
  return defineFeatures({
    ...(typeof group === "string" ? { group } : {}),
    ...(Array.isArray(tags) ? { tags: tags as string[] } : {}),
    features: Object.fromEntries(entriesOf(features).map(([id, one]) => [id, featureOf(one)])),
  });
}

const lineOf = (file: ts.SourceFile, node: ts.Node): number =>
  file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

/** The set one `defineFeatures(…)` call makes, or the problem that is why it is not literal data. */
function definedBy(file: ts.SourceFile, call: ts.CallExpression): DefinedFeatures {
  const line = lineOf(file, call);
  try {
    const [options] = call.arguments;
    if (options === undefined) throw new NotLiteral(call, "defineFeatures takes its options");
    return { line, set: setOf(options), problems: [] };
  } catch (error) {
    const at = error instanceof NotLiteral ? error.node : call;
    const { message } = error as Error;
    return { line, problems: [{ line: lineOf(file, at), message }] };
  }
}

/** Every `defineFeatures(…)` call of a source file, with its set or why it is not literal data. */
export function featuresDefinedIn(file: ts.SourceFile): readonly DefinedFeatures[] {
  const found: DefinedFeatures[] = [];
  const visit = (node: ts.Node): void => {
    const isDefine =
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === DEFINE_FEATURES;
    if (isDefine) found.push(definedBy(file, node));
    else ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The sets of a source text (a file at a git ref, whose name tells the language). */
export const featuresDefinedInText = (name: string, text: string): readonly DefinedFeatures[] =>
  featuresDefinedIn(ts.createSourceFile(name, text, ts.ScriptTarget.Latest));
