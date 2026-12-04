import { closeOf, tokensOf, type Token } from "./free-variables-lexer.js";

/**
 * The free variables of a function's source (#1466, decision 50): the names it reads that it does not
 * declare and that are no global. A function's text does not carry what those names hold — a closure
 * constant, an imported helper — so a digest of the text alone cannot see them change. The scan is a
 * lexer, not a parser, and it errs one way: a name it cannot place as declared is reported free (the
 * caller fails closed), never the other way round.
 */

const KEYWORDS = new Set(
  (
    "async await break case catch class const continue debugger default delete do else enum export extends " +
    "false finally for function if implements import in instanceof interface let new null of return static " +
    "super switch this throw true try typeof var void while with yield undefined get set"
  ).split(" "),
);
const DECLARERS = new Set(["const", "let", "var", "function", "class", "catch"]);
const VARIABLE_KEYWORDS = new Set(["const", "let", "var"]);
const OPEN = new Set(["(", "{", "["]);
const CLOSE = new Set([")", "}", "]"]);

/** How a token changes the bracket level: one in, one out, none. */
const bracketDelta = (text: string): number => Number(OPEN.has(text)) - Number(CLOSE.has(text));

const isName = (token: Token | undefined): token is Token =>
  token?.kind === "id" && !KEYWORDS.has(token.text);

/** The names of a binding pattern at `from`: a name, or what a `{ … }` / `[ … ]` declares (`{ key: name }` declares `name`). */
function patternNames(tokens: readonly Token[], from: number): string[] {
  const first = tokens[from];
  if (first === undefined) return [];
  if (first.kind === "id") return [first.text];
  if (!OPEN.has(first.text) || first.text === "(") return [];
  const end = closeOf(tokens, from);
  return tokens
    .slice(from + 1, end)
    .filter((one, at) => isName(one) && tokens[from + 1 + at + 1]?.text !== ":")
    .map((one) => one.text);
}

/** The index of the next top-level comma after `from`, stopping at the end of the statement or the enclosing bracket. */
function nextComma(tokens: readonly Token[], from: number): number {
  let level = 0;
  for (let step = from; step < tokens.length; step += 1) {
    const text = tokens[step]?.text ?? "";
    level += bracketDelta(text);
    if (level < 0 || (level === 0 && text === ";")) return -1;
    if (level === 0 && text === ",") return step;
  }
  return -1;
}

/** The names a `const a = 1, b = 2` declares after its first: each binding that starts after a top-level comma. */
function laterBindings(tokens: readonly Token[], at: number): string[] {
  const names: string[] = [];
  for (let comma = nextComma(tokens, at + 1); comma >= 0; comma = nextComma(tokens, comma + 1))
    names.push(...patternNames(tokens, comma + 1));
  return names;
}

/** The names after a declaring keyword at `at`. */
function declaredAfter(tokens: readonly Token[], at: number): string[] {
  const word = tokens[at]?.text ?? "";
  const skip = word === "catch" || (word === "function" && tokens[at + 1]?.text === "*") ? 2 : 1;
  const first = patternNames(tokens, at + skip);
  return VARIABLE_KEYWORDS.has(word) ? [...first, ...laterBindings(tokens, at)] : first;
}

/** Whether the token at `step` starts a parameter: it follows the `(`, a comma or a rest `...`. */
const startsParameter = (tokens: readonly Token[], open: number, step: number): boolean =>
  step === open + 1 || [",", "..."].includes(tokens[step - 1]?.text ?? "");

/** The names a parameter list opening at `open` declares: each top-level parameter, patterns included. */
function parameterNames(tokens: readonly Token[], open: number): string[] {
  const end = closeOf(tokens, open);
  const names: string[] = [];
  let level = 0;
  for (let step = open + 1; step < end; step += 1) {
    const text = tokens[step]?.text ?? "";
    if (level === 0 && startsParameter(tokens, open, step))
      names.push(...patternNames(tokens, step));
    level += bracketDelta(text);
  }
  return names;
}

/** Whether the `(` at `open` starts the parameters of an arrow function or a method. */
function opensParameters(tokens: readonly Token[], open: number): boolean {
  const after = tokens[closeOf(tokens, open) + 1]?.text;
  const before = tokens[open - 1];
  return after === "=>" || (after === "{" && (before?.kind === "id" || before?.text === "}"));
}

/** The names a source declares: after a declaring keyword, in parameter lists, and as a lone arrow parameter. */
function declaredIn(tokens: readonly Token[]): Set<string> {
  const names = new Set<string>();
  tokens.forEach((token, at) => {
    if (token.kind === "id" && DECLARERS.has(token.text))
      declaredAfter(tokens, at).forEach((name) => names.add(name));
    if (token.text === "(" && opensParameters(tokens, at))
      parameterNames(tokens, at).forEach((name) => names.add(name));
    if (token.kind === "id" && tokens[at + 1]?.text === "=>") names.add(token.text);
  });
  return names;
}

/** Whether the name at `at` is a reference: not a member (`a.name`) and not an object key (`{ name: … }`). */
function isReference(tokens: readonly Token[], at: number): boolean {
  const before = tokens[at - 1]?.text;
  const key = tokens[at + 1]?.text === ":" && (before === "{" || before === ",");
  return before !== "." && !key;
}

/** The names `source` reads that it does not declare and that are no global; sorted. */
export function freeVariablesOf(source: string): string[] {
  const tokens = tokensOf(source);
  const declared = declaredIn(tokens);
  const free = tokens
    .map((token, at) => ({ token, at }))
    .filter(
      ({ token }) => isName(token) && !declared.has(token.text) && !(token.text in globalThis),
    )
    .filter(({ at }) => isReference(tokens, at))
    .map(({ token }) => token.text);
  return [...new Set(free)].sort();
}
