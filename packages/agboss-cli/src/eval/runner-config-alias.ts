import { existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { kindOf, refuse } from "./runner-config-modules.js";

/** The names a config or a tsconfig maps to project code (see `runner-config-packages`). */

const plainName = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;

const isPlainFind = (
  node: ts.Expression,
): node is ts.StringLiteralLike | ts.RegularExpressionLiteral =>
  ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node);

/** One property of an alias entry: `find` (a string or a regular expression) or `replacement` (a string), plain. */
function aliasPropertyOk(property: ts.ObjectLiteralElementLike): {
  name: string;
  value: ts.Expression;
} {
  const name = ts.isPropertyAssignment(property) ? plainName(property.name) : undefined;
  if (!ts.isPropertyAssignment(property) || (name !== "find" && name !== "replacement"))
    return refuse(
      `${kindOf(property)}, an alias property that is neither \`find\` nor \`replacement\``,
    );
  const value = property.initializer;
  const plain = name === "find" ? isPlainFind(value) : ts.isStringLiteralLike(value);
  if (!plain) return refuse(`${kindOf(value)}, an alias value that is not a plain literal`);
  return { name, value };
}

/** One `{ find, replacement }` entry of a list alias: both plain literals, nothing else. */
function aliasEntryOk(entry: ts.Expression, into: string[]): void {
  if (!ts.isObjectLiteralExpression(entry))
    return refuse(`${kindOf(entry)}, an alias entry that is not written out`);
  const found = entry.properties.map(aliasPropertyOk).find((one) => one.name === "find");
  if (found === undefined) return refuse(`${kindOf(entry)}, an alias entry with no \`find\``);
  into.push(
    ts.isRegularExpressionLiteral(found.value)
      ? found.value.text
      : (found.value as ts.StringLiteralLike).text,
  );
}

/**
 * The keys an `alias` declares (a name, or a regular expression as `/source/flags`): the keys of an object whose
 * values are strings, or the `find` of each `{ find, replacement }` of a list. Anything the extractor does not read
 * whole — a computed key, a spread, a value that is not a literal — is refused: an alias it cannot see could map any name.
 */
export function aliasKeysOf(node: ts.Expression, into: string[]): void {
  if (ts.isArrayLiteralExpression(node)) {
    for (const element of node.elements) aliasEntryOk(element, into);
    return;
  }
  if (!ts.isObjectLiteralExpression(node))
    return refuse(`${kindOf(node)}, an alias that is not written out`);
  for (const property of node.properties) {
    const name = ts.isPropertyAssignment(property) ? plainName(property.name) : undefined;
    if (
      name === undefined ||
      !ts.isPropertyAssignment(property) ||
      !ts.isStringLiteralLike(property.initializer)
    )
      return refuse(`${kindOf(property)}, an alias that is not a plain \`name: "path"\``);
    into.push(name);
  }
}

/** Whether an alias key of the config (a name, or a regular expression as `/source/flags`) maps the specifier. */
export function aliased(specifier: string, aliases: readonly string[]): boolean {
  return aliases.some((key) => {
    const match = /^\/(.*)\/([a-z]*)$/s.exec(key);
    if (match === null) return specifier === key || specifier.startsWith(`${key}/`);
    try {
      return new RegExp(match[1] ?? "", match[2]).test(specifier);
    } catch {
      return true;
    }
  });
}

/** Whether the project's tsconfig maps the specifier: a `paths` pattern that matches it, or a file under `baseUrl`. */
export function mappedByTsconfig(root: string, specifier: string): boolean {
  const file = join(root, "tsconfig.json");
  if (!existsSync(file)) return false;
  const read = ts.readConfigFile(file, (path) => ts.sys.readFile(path));
  if (read.config === undefined) return true;
  const { paths, baseUrl } = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    root,
    undefined,
    file,
  ).options;
  const matches = (pattern: string): boolean => {
    const star = pattern.indexOf("*");
    return star < 0
      ? pattern === specifier
      : specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  };
  if (Object.keys(paths ?? {}).some(matches)) return true;
  if (baseUrl === undefined) return false;
  const base = join(baseUrl, specifier);
  return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.json`].some((one) =>
    existsSync(one),
  );
}
