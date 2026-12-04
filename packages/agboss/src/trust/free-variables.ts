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
const DECLARERS = new Set(["const", "let", "var", "function", "class"]);
const VARIABLE_KEYWORDS = new Set(["const", "let", "var"]);
/** The words whose `( … ) { … }` is a condition, never a parameter list (`catch (e) { … }` is read as one: `e` is its parameter). */
const CONDITIONS = new Set(["if", "while", "for", "switch", "with"]);
const OPEN = new Set(["(", "{", "["]);
const CLOSE = new Set([")", "}", "]"]);

/** How a token changes the bracket level: one in, one out, none. */
const bracketDelta = (text: string): number => Number(OPEN.has(text)) - Number(CLOSE.has(text));

const isName = (token: Token): boolean => token.kind === "id" && !KEYWORDS.has(token.text);

/** The text of the token at `at`; none past either end. */
const textAt = (tokens: readonly Token[], at: number): string | undefined => tokens[at]?.text;

/** The tokens between the brackets of a pattern or a parameter list, one list per top-level element. */
function elementsOf(inner: readonly Token[]): Token[][] {
  // Stryker disable next-line ArrayDeclaration: equivalent: an element that is a text holds no token, so no name
  const elements: Token[][] = [];
  let start = 0;
  let skipTo = 0;
  inner.forEach((token, at) => {
    if (at < skipTo) return;
    if (OPEN.has(token.text)) skipTo = closeOf(inner, at) + 1;
    else if (token.text === ",") {
      elements.push(inner.slice(start, at));
      start = at + 1;
    }
  });
  elements.push(inner.slice(start));
  return elements;
}

/** The names one element of a `{ … }` pattern declares: `key`, `key = value`, `key: target`, `[expr]: target`, `...rest`. */
function objectElementNames(element: readonly Token[]): string[] {
  const [first] = element;
  // Stryker disable next-line ArrayDeclaration: equivalent: a name no token has is declared, which no token reads
  if (first === undefined) return [];
  if (first.text === "...") return patternNames(element.slice(1));
  const keyEnd = first.text === "[" ? closeOf(element, 0) : 0;
  if (textAt(element, keyEnd + 1) === ":") return patternNames(element.slice(keyEnd + 2));
  return [first.text];
}

/** The names one element of a `[ … ]` pattern or of a parameter list declares: a target, or `...rest`. */
const targetNames = (element: readonly Token[]): string[] =>
  patternNames(textAt(element, 0) === "..." ? element.slice(1) : element);

/**
 * The names of the binding pattern that starts `tokens`: a name, or what a `{ … }` / `[ … ]` declares
 * (`{ key: name }` declares `name`). A default value (`{ a = limit }`) and a computed key (`{ [key]: a }`)
 * are read, never declared.
 */
function patternNames(tokens: readonly Token[]): string[] {
  const [first] = tokens;
  // Stryker disable next-line ArrayDeclaration: equivalent: a name no token has is declared, which no token reads
  if (first === undefined) return [];
  if (first.kind === "id") return [first.text];
  // Stryker disable next-line ArrayDeclaration: equivalent: a name no token has is declared, which no token reads
  if (first.text !== "{" && first.text !== "[") return [];
  const elements = elementsOf(tokens.slice(1, closeOf(tokens, 0)));
  return elements.flatMap(first.text === "{" ? objectElementNames : targetNames);
}

/** The index of the next top-level comma after `from`, stopping at the end of the statement or the enclosing bracket. */
function nextComma(tokens: readonly Token[], from: number): number {
  let level = 0;
  for (const [offset, token] of tokens.slice(from).entries()) {
    level += bracketDelta(token.text);
    if (level < 0 || (level === 0 && token.text === ";")) return -1;
    if (level === 0 && token.text === ",") return from + offset;
  }
  return -1;
}

/** The names a `const a = 1, b = 2` declares after its first: each binding that starts after a top-level comma. */
function laterBindings(tokens: readonly Token[], at: number): string[] {
  // Stryker disable next-line ArrayDeclaration: equivalent: a name no token has is declared, which no token reads
  const names: string[] = [];
  for (let comma = nextComma(tokens, at + 1); comma !== -1; comma = nextComma(tokens, comma + 1))
    names.push(...patternNames(tokens.slice(comma + 1)));
  return names;
}

/** The names after the declaring keyword `word` at `at`. */
function declaredAfter(tokens: readonly Token[], at: number, word: string): string[] {
  // only a generator's `function* name` has a star there
  const first = patternNames(tokens.slice(at + (textAt(tokens, at + 1) === "*" ? 2 : 1)));
  return VARIABLE_KEYWORDS.has(word) ? [...first, ...laterBindings(tokens, at)] : first;
}

/** The names a parameter list opening at `open` declares: each top-level parameter, patterns included. */
const parameterNames = (tokens: readonly Token[], open: number): string[] =>
  elementsOf(tokens.slice(open + 1, closeOf(tokens, open))).flatMap(targetNames);

/** Whether the `(` at `open` starts the parameters of an arrow function or a method. */
function opensParameters(tokens: readonly Token[], open: number): boolean {
  const after = textAt(tokens, closeOf(tokens, open) + 1);
  const before = tokens[open - 1];
  const named = before?.kind === "id" && !CONDITIONS.has(before.text);
  return after === "=>" || (after === "{" && (named || before?.text === "}"));
}

/** The names a source declares: after a declaring keyword, in parameter lists, and as a lone arrow parameter. */
function declaredIn(tokens: readonly Token[]): Set<string> {
  const names = new Set<string>();
  tokens.forEach((token, at) => {
    if (DECLARERS.has(token.text))
      declaredAfter(tokens, at, token.text).forEach((name) => names.add(name));
    if (token.text === "(" && opensParameters(tokens, at))
      parameterNames(tokens, at).forEach((name) => names.add(name));
    if (textAt(tokens, at + 1) === "=>") names.add(token.text);
  });
  return names;
}

/** Whether the name at `at` is a reference: not a member (`a.name`) and not an object key (`{ name: … }`). */
function isReference(tokens: readonly Token[], at: number): boolean {
  const before = textAt(tokens, at - 1);
  const key = textAt(tokens, at + 1) === ":" && (before === "{" || before === ",");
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
