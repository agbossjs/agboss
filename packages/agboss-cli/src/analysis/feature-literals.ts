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

/** The value of a literal expression; anything else is `NotLiteral`. */
function literalOf(node: ts.Expression): unknown {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return literalOf(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literalOf);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(
      node.properties.map((property) => {
        if (!ts.isPropertyAssignment(property))
          throw new NotLiteral(property, "a spread, a shorthand or a method");
        return [keyOf(property.name), literalOf(property.initializer)];
      }),
    );
  }
  if (ts.isTemplateExpression(node)) throw new NotLiteral(node, "a text computed at import");
  throw new NotLiteral(node, `${ts.SyntaxKind[node.kind]} is not literal data`);
}

/** One feature: a `Decision.<kind>(…)` call of literal arguments, built by the framework's own builder. */
function featureOf(node: ts.Expression): DecisionQuestion {
  const call = ts.isParenthesizedExpression(node) ? node.expression : node;
  const callee = ts.isCallExpression(call) ? call.expression : undefined;
  if (
    !ts.isCallExpression(call) ||
    callee === undefined ||
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== "Decision"
  ) {
    throw new NotLiteral(node, "a feature is Decision.boolean, Decision.choice or Decision.score");
  }
  const [instructions, second] = call.arguments.map(literalOf);
  if (typeof instructions !== "string")
    throw new NotLiteral(node, "the instructions are a text literal");
  try {
    switch (callee.name.text) {
      case "boolean":
        return Decision.boolean(
          instructions,
          second as { true: string; false: string } | undefined,
        );
      case "choice":
        return Decision.choice(instructions, second as Record<string, string | null>);
      case "score":
        return Decision.score(instructions, second as string[]);
    }
  } catch (error) {
    throw new NotLiteral(node, error instanceof Error ? error.message : String(error));
  }
  throw new NotLiteral(node, "a feature is Decision.boolean, Decision.choice or Decision.score");
}

/** The set `defineFeatures(<options>)` makes, from the literal options. */
function setOf(options: ts.Expression): FeatureSet {
  if (!ts.isObjectLiteralExpression(options))
    throw new NotLiteral(options, "the options are an object literal");
  const found = Object.fromEntries(
    options.properties.map((property) => {
      if (!ts.isPropertyAssignment(property))
        throw new NotLiteral(property, "a spread, a shorthand or a method");
      return [keyOf(property.name), property.initializer] as const;
    }),
  );
  const features = found["features"];
  if (features === undefined || !ts.isObjectLiteralExpression(features))
    throw new NotLiteral(options, "features is an object literal of Decision builders");
  const questions = Object.fromEntries(
    features.properties.map((property) => {
      if (!ts.isPropertyAssignment(property))
        throw new NotLiteral(property, "a spread, a shorthand or a method");
      return [keyOf(property.name), featureOf(property.initializer)] as const;
    }),
  );
  const { group, tags } = {
    group: found["group"] === undefined ? undefined : literalOf(found["group"]),
    tags: found["tags"] === undefined ? undefined : literalOf(found["tags"]),
  };
  return defineFeatures({
    ...(typeof group === "string" ? { group } : {}),
    ...(Array.isArray(tags) ? { tags: tags as string[] } : {}),
    features: questions,
  });
}

const lineOf = (file: ts.SourceFile, node: ts.Node): number =>
  file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

/** Every `defineFeatures(…)` call of a source file, with its set or why it is not literal data. */
export function featuresDefinedIn(file: ts.SourceFile): readonly DefinedFeatures[] {
  const found: DefinedFeatures[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "defineFeatures"
    ) {
      const [options] = node.arguments;
      const line = lineOf(file, node);
      try {
        if (options === undefined) throw new NotLiteral(node, "defineFeatures takes its options");
        found.push({ line, set: setOf(options), problems: [] });
      } catch (error) {
        const at = error instanceof NotLiteral ? error.node : node;
        found.push({
          line,
          problems: [
            {
              line: lineOf(file, at),
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        });
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The sets of a source text (a file at a git ref, whose name tells the language). */
export const featuresDefinedInText = (name: string, text: string): readonly DefinedFeatures[] =>
  featuresDefinedIn(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
