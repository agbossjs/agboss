/**
 * What the command of a container really runs (#1617): a role and a migration are read from the process, not from words that
 * happen to be in the text — `sh -c "agboss db migrate && exec node main.js --role worker"` serves.
 */
export type CommandRun =
  /** `agboss db migrate …` and nothing after it. */
  | { readonly kind: "migration" }
  /** One process that is no migration; `migratesFirst` when the shell ran one before it. No word at all is the image's own command. */
  | { readonly kind: "process"; readonly words: readonly string[]; readonly migratesFirst: boolean }
  /** A script whose last process is not plain from its text. */
  | { readonly kind: "undecided"; readonly why: string };

// Stryker disable next-line StringLiteral: split("/").at(-1) is always a string; undefined only occurs for [] where neither "" nor any fallback matches a known program
const programOf = (words: readonly string[]): string => (words[0] ?? "").split("/").at(-1) ?? "";

const SHELLS = new Set(["sh", "bash", "ash", "dash", "zsh"]);
/** Programs that run the words after them, as they are. */
const WRAPPERS = new Set([
  "tini",
  "dumb-init",
  "docker-init",
  "exec",
  "env",
  "npx",
  "bunx",
  "node",
]);
/** Package managers, with the subcommands that run the words after them. */
const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const RUNS_WORDS = new Set(["exec", "dlx", "x"]);
/** Options of `npx` whose value is the word after them. */
const TAKES_VALUE = new Set(["-p", "--package"]);
/** Shell steps that end by themselves and change nothing a rule asks. */
const PREPARATIONS = new Set([
  "cd",
  "chmod",
  "chown",
  "echo",
  "export",
  "mkdir",
  "set",
  "sleep",
  "true",
  "umask",
]);

// Stryker disable next-line ConditionalExpression,EqualityOperator: String(undefined) has no "=", so the regex already returns false (TS narrowing)
const isAssignment = (word: string | undefined): boolean =>
  word !== undefined && /^[A-Za-z_]\w*=/.test(word);

/** The words a program runs, when it is one that runs others: what follows its options; `undefined` for any other. */
function wrappedBy(words: readonly string[]): readonly string[] | undefined {
  // Stryker disable next-line StringLiteral: "" is not in RUNS_WORDS, same as undefined
  const runs = MANAGERS.has(programOf(words)) && RUNS_WORDS.has(words[1] ?? "") ? 2 : 1;
  if (runs === 1 && !WRAPPERS.has(programOf(words))) return undefined;
  const next = words.findIndex(
    // Stryker disable next-line StringLiteral: at >= runs >= 1, so words[at - 1] is always defined (and "" is not in TAKES_VALUE)
    (word, at) => at >= runs && !word.startsWith("-") && !TAKES_VALUE.has(words[at - 1] ?? ""),
  );
  return next === -1 ? undefined : words.slice(next);
}

/** The words from the program on: with no wrapper (`tini -g --`, `npx -y`, `pnpm exec`) and no `NAME=value` before it. */
function unwrapped(words: readonly string[]): readonly string[] {
  let rest = words;
  for (;;) {
    const next = isAssignment(rest[0]) ? rest.slice(1) : wrappedBy(rest);
    if (next === undefined) return rest;
    rest = next;
  }
}

/** The CLI's package as `npx` takes it, with a version or none. */
const CLI_PACKAGE = /^@agboss\/cli(?:@.*)?$/;

/** Whether the words run a script of `package.json` that is called a migration: `npm run migrate`, `yarn db:migrate`. */
function isMigrationScript(words: readonly string[]): boolean {
  if (!MANAGERS.has(programOf(words))) return false;
  const script = words.slice(1).find((word) => !word.startsWith("-") && word !== "run");
  // Stryker disable next-line ConditionalExpression: String(undefined) does not match migrate$ (TS narrowing)
  return script !== undefined && /^(?:[\w-]+:)?migrate$/.test(script);
}

/** Whether the words are the migration's command: `agboss db migrate`, that of a store's own package, or a script called so. */
function isMigration(words: readonly string[]): boolean {
  const own = unwrapped(words);
  if (isMigrationScript(own)) return true;
  // Stryker disable next-line StringLiteral: "" does not match CLI_PACKAGE, same as undefined
  const program = CLI_PACKAGE.test(own[0] ?? "")
    ? "agboss"
    : programOf(own).replace(/\.[cm]?js$/, "");
  return program === "agboss"
    ? own[1] === "db" && own[2] === "migrate"
    : /^agboss-[a-z]+$/.test(program) && own[1] === "migrate";
}

/**
 * What a script may hold and still be read: plain words, quotes with nothing expanded in them, the operators between commands, one output sent
 * where the other goes (`2>&1`), and a variable that is a whole word (`--port $PORT`) — which is no program and no part of one.
 */
const TOKEN =
  /\s*(?:(\d?>&\d(?=[\s;&|]|$))|(&&|\|\||[;|&\n])|((?<=^|[\s;&|])"?\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})"?(?=[\s;&|]|$))|((?:'[^']*'|"[^"$`\\]*"|[^\s'"`$\\(){}<>;|&#*?])+))/y;

/** The commands of a shell script, in order; `undefined` when it holds an expansion, a redirection, a group or a comment. */
function commandsOf(script: string): readonly (readonly string[])[] | undefined {
  const commands: string[][] = [[]];
  // a line break separates commands, any other space does not
  const text = script.trim().replaceAll(/[^\S\n]*\n\s*/g, " ; ");
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const found = TOKEN.exec(text);
    if (found === null) return undefined;
    // Stryker disable next-line StringLiteral: group 4 matches whenever the three earlier groups are undefined (TS narrowing)
    const [, redirected, operator, variable, word = ""] = found;
    if (operator !== undefined) commands.push([]);
    else if (redirected === undefined)
      commands
        // Stryker disable next-line OptionalChaining: commands starts as [[]] and only grows
        .at(-1)
        ?.push(variable?.replaceAll('"', "") ?? word.replaceAll(/'([^']*)'|"([^"]*)"/g, "$1$2"));
  }
  const own = commands.filter((words) => words.length > 0);
  return own.some((words) => unwrapped(words)[0]?.startsWith("$")) ? undefined : own;
}

/** The script of `sh -c "…"`, whatever wraps the shell; `undefined` for a command that is none. */
function scriptOf(words: readonly string[]): string | undefined {
  const own = unwrapped(words);
  if (!SHELLS.has(programOf(own))) return undefined;
  const flag = own.findIndex((word, at) => at > 0 && !word.startsWith("-"));
  const isInline = own.slice(1, flag).some((word) => /^-[a-z]*c[a-z]*$/.test(word));
  // Stryker disable next-line ConditionalExpression,LogicalOperator,UnaryOperator: own[-1] is undefined and isInline is false whenever flag === 1
  return isInline && flag !== -1 ? own[flag] : undefined;
}

/** What the words of a container run. */
export function runOf(words: readonly string[]): CommandRun {
  const script = scriptOf(words);
  if (script === undefined)
    return isMigration(words)
      ? { kind: "migration" }
      : { kind: "process", words, migratesFirst: false };
  const commands = commandsOf(script);
  if (commands === undefined)
    return { kind: "undecided", why: "its shell script expands, groups or redirects something" };
  const own = commands.filter((one) => !PREPARATIONS.has(programOf(one)));
  const processes = own.filter((one) => !isMigration(one));
  const [process, ...others] = processes;
  if (own.length === 0) return { kind: "undecided", why: "its shell script starts nothing" };
  if (process === undefined) return { kind: "migration" };
  if (others.length > 0)
    return { kind: "undecided", why: `its shell script runs ${String(processes.length)} programs` };
  return { kind: "process", words: process, migratesFirst: own.length > 1 };
}
