/**
 * The tokens of a function's source for `freeVariablesOf` (#1466): a lexer, not a parser. The contents of
 * strings, comments and regexes are dropped; a template's `${}` parts are kept as parenthesised code.
 */

/** One token: a name, a punctuation mark (`=>` and `...` are one each) or a value whose content is dropped. */
export interface Token {
  readonly text: string;
  readonly kind: "id" | "punct" | "value";
}

/** Where the lexer is: the source, the position, what it has read, and the open `${` of the templates it is in. */
interface Lexer {
  readonly source: string;
  at: number;
  depth: number;
  readonly out: Token[];
  readonly templates: number[];
}

const IDENT = /[A-Za-z_$][\w$]*/y;
const OPENING = new Set(["{", "(", "["]);
const CLOSING = new Set(["}", ")", "]"]);
/** What a `/` may follow and still start a regex (after anything else it divides). */
const REGEX_AFTER = new Set("=> return typeof ( , = : [ ! & | ? { } ; + - * % < > ~ ^".split(" "));

const charAt = (lexer: Lexer, offset = 0): string => lexer.source[lexer.at + offset] ?? "";
const push = (lexer: Lexer, text: string, kind: Token["kind"]): void => {
  lexer.out.push({ text, kind });
};

/** A quoted string: its content is dropped. */
function readQuoted(lexer: Lexer): boolean {
  const quote = charAt(lexer);
  if (quote !== '"' && quote !== "'") return false;
  lexer.at += 1;
  while (lexer.at < lexer.source.length && charAt(lexer) !== quote)
    lexer.at += charAt(lexer) === "\\" ? 2 : 1;
  lexer.at += 1;
  push(lexer, quote, "value");
  return true;
}

/** The text of a template up to its end or its next `${`, which opens a parenthesis. */
function readTemplateText(lexer: Lexer): void {
  while (lexer.at < lexer.source.length) {
    const ch = charAt(lexer);
    if (ch === "`") {
      lexer.at += 1;
      push(lexer, "`", "value");
      return;
    }
    if (ch === "$" && charAt(lexer, 1) === "{") {
      lexer.at += 2;
      lexer.templates.push(lexer.depth);
      lexer.depth += 1;
      push(lexer, "(", "punct");
      return;
    }
    lexer.at += ch === "\\" ? 2 : 1;
  }
}

function readTemplate(lexer: Lexer): boolean {
  if (charAt(lexer) !== "`") return false;
  lexer.at += 1;
  readTemplateText(lexer);
  return true;
}

/** A line comment or a block comment, dropped. */
function readComment(lexer: Lexer): boolean {
  if (charAt(lexer) !== "/" || (charAt(lexer, 1) !== "/" && charAt(lexer, 1) !== "*")) return false;
  const line = charAt(lexer, 1) === "/";
  const end = line
    ? lexer.source.indexOf("\n", lexer.at)
    : lexer.source.indexOf("*/", lexer.at + 2);
  lexer.at = end < 0 ? lexer.source.length : end + (line ? 1 : 2);
  return true;
}

/** The end of a regex literal's body: the closing `/` outside a character class. */
function regexEnd(lexer: Lexer): number {
  let at = lexer.at + 1;
  let inClass = false;
  while (at < lexer.source.length && (lexer.source[at] !== "/" || inClass)) {
    const ch = lexer.source[at];
    if (ch === "\\") at += 1;
    else if (ch === "[" || ch === "]") inClass = ch === "[";
    at += 1;
  }
  return at + 1;
}

/** A regex literal (a `/` where an expression may start): its body and flags are dropped. */
function readRegex(lexer: Lexer): boolean {
  if (charAt(lexer) !== "/" || !REGEX_AFTER.has(lexer.out.at(-1)?.text ?? "(")) return false;
  lexer.at = regexEnd(lexer);
  while (/[a-z]/.test(charAt(lexer))) lexer.at += 1;
  push(lexer, "/", "value");
  return true;
}

function readNumber(lexer: Lexer): boolean {
  if (!/[0-9]/.test(charAt(lexer))) return false;
  while (/[\w.]/.test(charAt(lexer))) lexer.at += 1;
  push(lexer, "0", "value");
  return true;
}

function readWord(lexer: Lexer): boolean {
  IDENT.lastIndex = lexer.at;
  const word = IDENT.exec(lexer.source);
  if (word === null) return false;
  lexer.at += word[0].length;
  push(lexer, word[0], "id");
  return true;
}

/** `=>` and `...`, one token each. */
function readCompound(lexer: Lexer): boolean {
  const two = lexer.source.slice(lexer.at, lexer.at + 2);
  const three = lexer.source.slice(lexer.at, lexer.at + 3);
  const text = three === "..." ? three : two === "=>" ? two : undefined;
  if (text === undefined) return false;
  lexer.at += text.length;
  push(lexer, text, "punct");
  return true;
}

/** One punctuation mark; the `}` that closes a template's `${` goes on reading the template. */
function readPunct(lexer: Lexer): boolean {
  const ch = charAt(lexer);
  if (OPENING.has(ch)) lexer.depth += 1;
  if (CLOSING.has(ch)) lexer.depth -= 1;
  lexer.at += 1;
  if (ch === "}" && lexer.templates.at(-1) === lexer.depth) {
    lexer.templates.pop();
    push(lexer, ")", "punct");
    readTemplateText(lexer);
    return true;
  }
  push(lexer, ch, "punct");
  return true;
}

const READERS = [
  readQuoted,
  readTemplate,
  readComment,
  readRegex,
  readNumber,
  readWord,
  readCompound,
  readPunct,
] as const;

/** The tokens of a source. */
export function tokensOf(source: string): Token[] {
  const lexer: Lexer = { source, at: 0, depth: 0, out: [], templates: [] };
  while (lexer.at < source.length) {
    if (/\s/.test(charAt(lexer))) lexer.at += 1;
    else READERS.some((read) => read(lexer));
  }
  return lexer.out;
}

/** The index of the bracket that closes the one opening at `open`. */
export function closeOf(tokens: readonly Token[], open: number): number {
  let level = 0;
  for (let at = open; at < tokens.length; at += 1) {
    const text = tokens[at]?.text ?? "";
    if (OPENING.has(text)) level += 1;
    if (CLOSING.has(text)) level -= 1;
    if (level === 0 && CLOSING.has(text)) return at;
  }
  return tokens.length - 1;
}
