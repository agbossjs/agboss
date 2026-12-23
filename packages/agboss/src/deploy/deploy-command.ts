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

const programOf = (words: readonly string[]): string => (words[0] ?? "").split("/").at(-1) ?? "";

const SHELLS = new Set(["sh", "bash", "ash", "dash", "zsh"]);
/** Programs that run the words after them, as they are. */
const WRAPPERS = new Set(["tini", "dumb-init", "docker-init", "exec", "env", "npx", "node"]);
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

const isAssignment = (word: string | undefined): boolean =>
  word !== undefined && /^[A-Za-z_]\w*=/.test(word);

/** The words from the program on: with no wrapper (`tini -g --`, `npx -y`, `exec`) and no `NAME=value` before it. */
function unwrapped(words: readonly string[]): readonly string[] {
  let rest = words;
  for (;;) {
    if (isAssignment(rest[0])) rest = rest.slice(1);
    else if (rest.length > 1 && WRAPPERS.has(programOf(rest))) {
      const next = rest.findIndex((word, at) => at > 0 && !word.startsWith("-"));
      if (next === -1) return rest;
      rest = rest.slice(next);
    } else return rest;
  }
}

/** Whether the words are the migration's command: `agboss db migrate`, or that of a store's own package. */
function isMigration(words: readonly string[]): boolean {
  const own = unwrapped(words);
  const program = programOf(own).replace(/\.[cm]?js$/, "");
  return program === "agboss"
    ? own[1] === "db" && own[2] === "migrate"
    : /^agboss-[a-z]+$/.test(program) && own[1] === "migrate";
}

/** What a script may hold and still be read: plain words, quotes with nothing expanded in them, and the operators between commands. */
const TOKEN = /\s*(?:(&&|\|\||[;|&\n])|((?:'[^']*'|"[^"$`\\]*"|[^\s'"`$\\(){}<>;|&#*?])+))/y;

/** The commands of a shell script, in order; `undefined` when it holds an expansion, a redirection, a group or a comment. */
function commandsOf(script: string): readonly (readonly string[])[] | undefined {
  const commands: string[][] = [[]];
  // a line break separates commands, any other space does not
  const text = script.trim().replaceAll(/[^\S\n]*\n\s*/g, " ; ");
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const found = TOKEN.exec(text);
    if (found === null) return undefined;
    if (found[1] !== undefined) commands.push([]);
    else commands.at(-1)?.push((found[2] ?? "").replaceAll(/'([^']*)'|"([^"]*)"/g, "$1$2"));
  }
  return commands.filter((words) => words.length > 0);
}

/** The script of `sh -c "…"`, whatever wraps the shell; `undefined` for a command that is none. */
function scriptOf(words: readonly string[]): string | undefined {
  const own = unwrapped(words);
  if (!SHELLS.has(programOf(own))) return undefined;
  const flag = own.findIndex((word, at) => at > 0 && !word.startsWith("-"));
  const isInline = own.slice(1, flag).some((word) => /^-[a-z]*c[a-z]*$/.test(word));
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
