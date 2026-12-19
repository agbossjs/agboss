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

/** The value of a keyword or a plain literal; `undefined` when `node` is neither. */
function plainOf(node: ts.Expression): { readonly value: unknown } | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return { value: node.text };
  if (ts.isNumericLiteral(node)) return { value: Number(node.text) };
  const keywords = new Map<ts.SyntaxKind, unknown>([
    [ts.SyntaxKind.TrueKeyword, true],
    [ts.SyntaxKind.FalseKeyword, false],
    [ts.SyntaxKind.NullKeyword, null],
  ]);
  return keywords.has(node.kind) ? { value: keywords.get(node.kind) } : undefined;
}

/** The value of a literal expression; anything else is `NotLiteral`. */
function literalOf(node: ts.Expression): unknown {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return literalOf(node.expression);
  const plain = plainOf(node);
  if (plain !== undefined) return plain.value;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literalOf);
  if (ts.isObjectLiteralExpression(node))
    return Object.fromEntries(entriesOf(node).map(([key, value]) => [key, literalOf(value)]));
  if (ts.isTemplateExpression(node)) throw new NotLiteral(node, "a text computed at import");
  throw new NotLiteral(node, `${ts.SyntaxKind[node.kind]} is not literal data`);
}

const NOT_A_FEATURE = "a feature is Decision.boolean, Decision.choice or Decision.score";

/** The builder a `Decision.<kind>(…)` call names; `NotLiteral` for any other call. */
function builderOf(node: ts.Expression): {
  readonly kind: string;
  readonly call: ts.CallExpression;
} {
  const call = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (!ts.isCallExpression(call)) throw new NotLiteral(node, NOT_A_FEATURE);
  const callee = call.expression;
  const isBuilder =
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Decision";
  if (!isBuilder) throw new NotLiteral(node, NOT_A_FEATURE);
  return { kind: callee.name.text, call };
}

/** One feature: a `Decision.<kind>(…)` call of literal arguments, built by the framework's own builder. */
function featureOf(node: ts.Expression): DecisionQuestion {
  const { kind, call } = builderOf(node);
  const [instructions, second] = call.arguments.map(literalOf);
  if (typeof instructions !== "string")
    throw new NotLiteral(node, "the instructions are a text literal");
  try {
    if (kind === "boolean")
      return Decision.boolean(instructions, second as { true: string; false: string } | undefined);
    if (kind === "choice")
      return Decision.choice(instructions, second as Record<string, string | null>);
    if (kind === "score") return Decision.score(instructions, second as string[]);
  } catch (error) {
    throw new NotLiteral(node, error instanceof Error ? error.message : String(error));
  }
  throw new NotLiteral(node, NOT_A_FEATURE);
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
    const message = error instanceof Error ? error.message : String(error);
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
      node.expression.text === "defineFeatures";
    if (isDefine) found.push(definedBy(file, node));
    else ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The sets of a source text (a file at a git ref, whose name tells the language). */
export const featuresDefinedInText = (name: string, text: string): readonly DefinedFeatures[] =>
  featuresDefinedIn(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
